import http from "node:http";
import path from "node:path";

import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyHttpProxy from "@fastify/http-proxy";
import fastifyOauth2, { type OAuth2Namespace } from "@fastify/oauth2";
import fastifySession from "@fastify/session";
import fastifyStatic from "@fastify/static";

import { canvasToHpgl, type CanvasStroke } from "./hpg1/canvas.ts";
import { commandsToSegments, hpglToSvg } from "./hpg1/preview.ts";
import { estimatePlot } from "./hpg1/estimate.ts";
import {
  cancelJob,
  describeFailure,
  getQueue,
  plotHpgl,
  sanitizePens,
  type PlotEvent,
} from "./hpg1/plotter-link.ts";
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
import { BATCHMATE_USER_VERSION, fetchBatchmateUser, type BatchmateUser } from "./batchmate.ts";

declare module "fastify" {
  interface FastifyInstance {
    batchmateOAuth2: OAuth2Namespace;
  }
  interface Session {
    authenticated?: boolean;
    accessToken?: string;
    /** From batchmate's userinfo. null = looked up and unavailable; undefined = not yet. */
    user?: BatchmateUser | null;
  }
}

// plotq, the print queue on the plotter Pi (systemd unit `plotq`, port 3001). Reached over
// Tailscale by default, like the camera below; on the RC LAN http://plotpi.local:3001 also works.
const PLOTQ_URL = process.env.PLOTQ_URL ?? "http://plotpi.ts.batchmate.cloud:3001";
// The job owner on the kiosk when we can't get the person's batchmate username.
// plotq allows only [A-Za-z0-9_-].
const PLOTQ_USER = process.env.PLOTQ_USER ?? "disco";

const MAX_PLOT_NAME = 80;
// plotq refuses request bodies over 5 MB.
const MAX_PASTED_HPGL_BYTES = 5 * 1024 * 1024 - 1024;

// Freehand strokes are verbose. 8MB is generous for a full page of drawing while still
// refusing to buffer an unbounded request body.
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Jobs this server put on the queue, and the plotq user who sent each. plotq has no auth, so
 * this is what stops /api/plot/cancel from being a way to cancel other people's plots. plotq
 * itself guarantees only one job plots at a time, so there's no need to refuse a second send.
 */
const ourJobs = new Map<string, string>();

function plotqUserFor(session: { user?: BatchmateUser | null }): string {
  return session.user?.plotqUser ?? PLOTQ_USER;
}

/**
 * Whether the logged-in person sent this job. Jobs sent since this server started are known for
 * sure. Older ones are matched on plotq's owner field - but only for a real batchmate username,
 * since everyone without one shares the PLOTQ_USER fallback.
 */
function isMine(job: { id: string; user: string }, plotqUser: string): boolean {
  const sender = ourJobs.get(job.id);
  if (sender !== undefined) return sender === plotqUser;
  return plotqUser !== PLOTQ_USER && job.user === plotqUser;
}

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
  // openid + profile let us read who logged in (see batchmate.ts), to name their plot-queue jobs.
  scope: ["openid", "profile"],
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
  request.session.user = await fetchBatchmateUser(token.access_token, request.log);

  // if later need to refresh the token this can be used
  // const { token: newToken } = await this.getNewAccessTokenUsingRefreshToken(token)

  return reply.redirect("/");
});


fastify.register(function authedAPIScope(instance) {
  instance.addHook("preHandler", async (request, reply) => {
    if (!request.session.authenticated) {
        return reply.code(401).send({ error: "Unauthorized" });
    }
    // Sessions from before the app asked for a profile, or named under older rules (e.g. by
    // email address): look up again once, remember the answer.
    const user = request.session.user;
    const stale = user === undefined || (user !== null && user.version !== BATCHMATE_USER_VERSION);
    if (stale && request.session.accessToken) {
      request.session.user = await fetchBatchmateUser(request.session.accessToken, request.log);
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
      plotter: { url: PLOTQ_URL, configured: PLOTQ_URL.length > 0 },
      user: {
        name: request.session.user?.name ?? null,
        plotqUser: plotqUserFor(request.session),
        fromBatchmate: Boolean(request.session.user),
      },
    });
  });

  instance.post("/api/plot", async function (request, reply) {
    reply.hijack();
    await handlePlotRequest((request.body ?? {}) as any, plotqUserFor(request.session), reply.raw);
  });

  // A read-only view of plotq's queue for /queue.html. Deliberately not a proxy of plotq itself:
  // that would hand every logged-in user the operator controls (hold/release/pause/reorder),
  // and releasing the queue remotely skips the paper-and-pen check at the plotter.
  instance.get("/api/queue", async function (request, reply) {
    try {
      const queue = await getQueue(PLOTQ_URL);
      const me = plotqUserFor(request.session);
      const job = (j: { id: string; name: string; user: string }) => ({
        id: j.id,
        name: j.name,
        user: j.user,
        mine: isMine(j, me),
      });
      return reply.send({
        hold: queue.hold,
        active: queue.active ? { ...job(queue.active), paused: Boolean(queue.active.paused) } : null,
        pending: queue.pending.map(job),
        recent: queue.recent.map((j) => ({
          ...job(j),
          state: j.state,
          finished: j.finished,
          message:
            j.state === "failed" ? describeFailure(j.reason, j.exitCode) : null,
        })),
      });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  instance.post("/api/plot/cancel", async function (request, reply) {
    const id = (request.body as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string") {
      return reply.code(400).send({ error: "`id` must be a string" });
    }
    try {
      const me = plotqUserFor(request.session);
      let mine = ourJobs.has(id) ? ourJobs.get(id) === me : false;
      if (!ourJobs.has(id)) {
        // Sent before this server started: check the owner on the queue itself.
        const queue = await getQueue(PLOTQ_URL);
        const job = [queue.active, ...queue.pending].find((j) => j?.id === id);
        mine = job ? isMine(job, me) : false;
      }
      if (!mine) return reply.code(404).send({ error: "No plot of yours with that id." });
      // The /api/plot stream for this job is still polling, and reports the `cancelled` itself.
      return reply.send({ stopped: await cancelJob(PLOTQ_URL, id) });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Preview for HP-GL a person pasted or opened from a file. Shows the pen-sanitised version,
  // since that is what /api/plot will actually send.
  instance.post("/api/hpgl/preview", async function (request, reply) {
    const raw = (request.body as { hpgl?: unknown } | undefined)?.hpgl;
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return reply.code(400).send({ error: "Paste some HP-GL first." });
    }
    if (Buffer.byteLength(raw) > MAX_PASTED_HPGL_BYTES) {
      return reply.code(413).send({ error: "That's more than the queue's 5 MB limit." });
    }
    const { hpgl, rewritten } = sanitizePens(raw);
    const segments = commandsToSegments(hpgl);
    const pens = [...new Set(segments.map((s) => s.pen))].sort((a, b) => a - b);
    return reply.send({
      svg: hpglToSvg(hpgl, { showBounds: true }),
      segments: segments.length,
      pens,
      rewritten,
      characters: hpgl.length,
      estimate: estimatePlot(hpgl),
    });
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
 * Puts a plot on the Pi's queue and reports on it as newline-delimited JSON until it ends.
 *
 * NDJSON rather than SSE because the browser needs to POST the plot up front, which EventSource
 * cannot do; `fetch` + a stream reader handles both halves in one request.
 */
async function handlePlotRequest(
  body: { hpgl?: unknown; name?: unknown },
  plotqUser: string,
  res: http.ServerResponse,
): Promise<void> {
  if (typeof body.hpgl !== "string" || body.hpgl.trim().length === 0) {
    sendJson(res, 400, { error: "`hpgl` must be a non-empty string" });
    return;
  }
  if (!PLOTQ_URL) {
    sendJson(res, 503, {
      error: "No plotter configured. Start the server with PLOTQ_URL=http://<pi>:3001.",
    });
    return;
  }

  // Free text on the kiosk (plotq slugifies it for its own file names); just keep it tidy.
  const requestedName =
    typeof body.name === "string"
      ? body.name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PLOT_NAME)
      : "";
  // Unnamed plots go by who sent them, e.g. "Ada-Lovelace.hpgl".
  const name = requestedName || `${plotqUser}.hpgl`;

  const { hpgl, rewritten } = sanitizePens(body.hpgl);
  const controller = new AbortController();

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (event: PlotEvent) => {
    if (event.type === "queued") ourJobs.set(event.id, plotqUser);
    if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };

  // The browser going away only stops us watching. The job stays on the queue: an operator at
  // the plotter has to approve it before it starts, and can cancel it from the kiosk.
  res.on("close", () => controller.abort());

  if (rewritten > 0) {
    send({
      type: "warning",
      message: `${rewritten} pen selection(s) named a broken carousel slot and were moved to pen ${DEFAULT_PEN}.`,
    });
  }

  try {
    await plotHpgl(hpgl, {
      baseUrl: PLOTQ_URL,
      user: plotqUser,
      name,
      signal: controller.signal,
      onEvent: send,
    });
  } catch (err) {
    send({ type: "error", message: err instanceof Error ? err.message : String(err) });
  } finally {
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
  });

  // Round-trip the HPGL back through the interpreter rather than drawing the SVG from the
  // strokes directly. The preview then reflects what the plotter will actually receive -
  // simplification, pen ordering, Y flip and all - instead of what the user drew.
  sendJson(res, 200, {
    hpgl,
    svg: hpglToSvg(hpgl, { showBounds: true }),
    stats: { ...stats, estimate: estimatePlot(hpgl) },
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
