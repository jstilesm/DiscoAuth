import http from "node:http";
import path from "node:path";

import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyHttpProxy from "@fastify/http-proxy";
import fastifyOauth2, { type OAuth2Namespace } from "@fastify/oauth2";
import fastifySession from "@fastify/session";
import fastifyStatic from "@fastify/static";

import { canvasToHpgl, type CanvasStroke } from "./hpg1/canvas.ts";
import { hpglToSvg } from "./hpg1/preview.ts";
import { sanitizePens, streamHpgl, type PlotEvent } from "./hpg1/plotter-link.ts";
import {
  AVAILABLE_PENS,
  BED_MM,
  DEFAULT_PEN,
  INK_HALO_COLOR,
  PEN_COLORS,
  PEN_INKS,
  UNITS_PER_MM,
  isLightInk,
  resolvePen,
} from "./hpg1/bed.ts";
import { proxyAgent } from "./dispatcher.ts";

declare module "fastify" {
  interface FastifyInstance {
    batchmateOAuth2: OAuth2Namespace;
  }
  interface Session {
    authenticated?: boolean;
    accessToken?: string;
  }
}

// The Pi bridging websocketd to /dev/ttyUSB0. Its address changes with DHCP, so it is an env
// var rather than a constant:  PLOTTER_WS="ws://$(plotnet ip | awk '{print $1}'):8080" npm run web
const PLOTTER_WS = process.env.PLOTTER_WS ?? "";
const PLOTTER_BAUD = Number(process.env.PLOTTER_BAUD ?? 9600);

// Freehand strokes are verbose. 8MB is generous for a full page of drawing while still
// refusing to buffer an unbounded request body.
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * The plotter is one physical machine, so exactly one plot may be in flight at a time.
 * Interleaving two drawings' commands would not fail loudly - it would just draw garbage - so
 * the second request is refused rather than queued.
 */
let activePlot: { controller: AbortController; startedAt: number } | null = null;

const fastify = Fastify({
  logger: true,
  trustProxy: true,
  bodyLimit: MAX_BODY_BYTES,
});

fastify.register(fastifyCookie);
fastify.register(fastifySession, {
  secret: process.env.SESSION_SECRET!,
  cookie: {
    secure: "auto",
    httpOnly: true,
    sameSite: "lax",
  },
});

fastify.register(fastifyOauth2, {
  name: "batchmateOAuth2",
  scope: [],
  credentials: {
    client: {
      id: process.env.OAUTH_ID!,
      secret: process.env.OAUTH_SECRET!,
    },
    auth: {
      tokenHost: "https://batchmate.id",
      tokenPath: "/oauth/token",
      authorizeHost: "https://batchmate.id",
      authorizePath: "/oauth/authorize",
    },
  },
  startRedirectPath: "/login",
  callbackUri: process.env.SESSION_URL!,
  pkce: "S256",
  hostPrefixedCookies: true,
});

// The service provider redirect the user here after successful login
fastify.get("/login/callback", async function (request, reply) {
  const { token } = await fastify.batchmateOAuth2.getAccessTokenFromAuthorizationCodeFlow(
    request,
    reply,
  );

  await request.session.regenerate();
  request.session.authenticated = true;
  request.session.accessToken = token.access_token;

  // if later need to refresh the token this can be used
  // const { token: newToken } = await this.getNewAccessTokenUsingRefreshToken(token)

  return reply.redirect("/");
});


fastify.register(function authedAPIScope(instance) {
  instance.addHook("preHandler", async (request, reply) => {
    if (!request.session.authenticated) {
        return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  instance.get("/api/config", async function (request, reply) {
    return reply.send({
      bedMM: BED_MM,
      unitsPerMM: UNITS_PER_MM,
      penColors: PEN_COLORS,
      penNames: Object.fromEntries(AVAILABLE_PENS.map((pen) => [pen, PEN_INKS[pen].name])),
      // Decided here rather than in the browser so the canvas and the SVG preview agree
      // on which inks need a halo.
      lightPens: AVAILABLE_PENS.filter((pen) => isLightInk(PEN_COLORS[pen])),
      haloColor: INK_HALO_COLOR,
      availablePens: AVAILABLE_PENS,
      defaultPen: DEFAULT_PEN,
      plotter: { url: PLOTTER_WS, configured: PLOTTER_WS.length > 0 },
    });
  });

  instance.post("/api/plot", async function (request, reply) {
    reply.hijack();
    await handlePlotRequest((request.body ?? {}) as any, reply.raw);
  });

  instance.post("/api/plot/cancel", async function (request, reply) {
    const running = activePlot !== null;
    activePlot?.controller.abort();
    reply.send({ stopped: running });
  });

  instance.post("/api/hpgl", async function (request, reply) {
    reply.hijack();
    handleHpglRequest((request.body ?? {}) as any, reply.raw);
  });
});

fastify.register(function authedScope(instance) {
  instance.addHook("preHandler", async (request, reply) => {
    if (!request.session.authenticated) {
        return reply.redirect("/login")
      }
  });

  instance.register(fastifyStatic, {
    root: path.join(import.meta.dirname, "web"),
    prefix: "/",
  });

  instance.register(fastifyHttpProxy, {
    upstream: "http://plotpi.ts.batchmate.cloud:8889/cam",
    prefix: "/cam",
    undici: proxyAgent as any,
  });
});


fastify.listen({ host: "0.0.0.0", port: 3000 }, function (err, address) {
  if (err) {
    fastify.log.error(err);
    process.exit(1);
  }
});

/**
 * Streams a plot to the machine, reporting back as newline-delimited JSON.
 *
 * NDJSON rather than SSE because the browser needs to POST the plot up front, which EventSource
 * cannot do; `fetch` + a stream reader handles both halves in one request.
 */
async function handlePlotRequest(
  body: { hpgl?: unknown },
  res: http.ServerResponse,
): Promise<void> {
  if (typeof body.hpgl !== "string" || body.hpgl.trim().length === 0) {
    sendJson(res, 400, { error: "`hpgl` must be a non-empty string" });
    return;
  }
  if (!PLOTTER_WS) {
    sendJson(res, 503, {
      error: "No plotter configured. Start the server with PLOTTER_WS=ws://<pi-ip>:8080.",
    });
    return;
  }
  if (activePlot) {
    sendJson(res, 409, {
      error: `A plot has been running for ${Math.round((Date.now() - activePlot.startedAt) / 1000)}s. Stop it first.`,
    });
    return;
  }

  const { hpgl, rewritten } = sanitizePens(body.hpgl);
  const controller = new AbortController();
  activePlot = { controller, startedAt: Date.now() };

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (event: PlotEvent) => {
    if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };

  // The browser navigating away or hitting Stop drops the request; that has to abort the
  // stream too, or the plotter would keep drawing with nobody watching.
  res.on("close", () => controller.abort());

  if (rewritten > 0) {
    send({
      type: "warning",
      message: `${rewritten} pen selection(s) named a broken carousel slot and were moved to pen ${DEFAULT_PEN}.`,
    });
  }

  try {
    await streamHpgl(hpgl, {
      url: PLOTTER_WS,
      baud: PLOTTER_BAUD,
      signal: controller.signal,
      onEvent: send,
    });
  } catch (err) {
    send({ type: "error", message: err instanceof Error ? err.message : String(err) });
  } finally {
    activePlot = null;
    res.end();
  }
}

interface HpglRequest {
  strokes?: CanvasStroke[];
  canvasWidth?: number;
  canvasHeight?: number;
  marginMM?: number;
  toleranceMM?: number;
  smoothPasses?: number;
  defaultPen?: number;
  maxPointsPerCommand?: number;
}

function handleHpglRequest(body: HpglRequest, res: http.ServerResponse): void {
  const { strokes, canvasWidth, canvasHeight } = body;

  if (!Array.isArray(strokes)) {
    sendJson(res, 400, { error: "`strokes` must be an array" });
    return;
  }
  if (
    !Number.isFinite(canvasWidth) ||
    !Number.isFinite(canvasHeight) ||
    canvasWidth! <= 0 ||
    canvasHeight! <= 0
  ) {
    sendJson(res, 400, { error: "`canvasWidth` and `canvasHeight` must be positive numbers" });
    return;
  }

  // Never trust client geometry: a NaN or a string coordinate would silently poison the
  // whole plot with `PA NaN,NaN`, which the plotter would choke on rather than reject.
  const clean: CanvasStroke[] = [];
  for (const stroke of strokes) {
    if (!stroke || !Array.isArray(stroke.points)) continue;
    const points = stroke.points.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
    if (points.length === 0) continue;
    // Slots 0-3 are broken hardware, so a client asking for one gets the default pen
    // instead - the plotter must never be told to pick up a pen that isn't there.
    clean.push({
      pen: resolvePen(Math.round(stroke.pen)),
      points,
      smooth: stroke.smooth !== false,
      simplify: stroke.simplify !== false,
    });
  }

  const { hpgl, stats } = canvasToHpgl(clean, {
    canvasWidth: canvasWidth!,
    canvasHeight: canvasHeight!,
    marginMM: Number.isFinite(body.marginMM) ? body.marginMM : undefined,
    toleranceMM: Number.isFinite(body.toleranceMM) ? body.toleranceMM : undefined,
    smoothPasses: Number.isFinite(body.smoothPasses) ? body.smoothPasses : undefined,
    defaultPen: Number.isFinite(body.defaultPen) ? body.defaultPen : undefined,
    maxPointsPerCommand: Number.isFinite(body.maxPointsPerCommand)
      ? Math.max(1, Math.min(64, Math.round(body.maxPointsPerCommand!)))
      : undefined,
  });

  // Round-trip the HPGL back through the interpreter rather than drawing the SVG from the
  // strokes directly. The preview then reflects what the plotter will actually receive -
  // simplification, pen ordering, Y flip and all - instead of what the user drew.
  sendJson(res, 200, { hpgl, svg: hpglToSvg(hpgl, { showBounds: true }), stats });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
