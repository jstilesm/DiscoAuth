// Sends HP-GL to `plotq`, the print queue on the plotter Pi, and follows the job until it ends.
//
// plotq (a systemd unit on the Pi, `node /home/rc/plotq/server.js`, port 3001) takes a whole
// plot in one request and feeds it to the plotter itself through the same `itsaliveplot`
// script the old websocketd bridge used - `fold -w60`, ESC.B buffer polling, /dev/ttyUSB0 at
// 9600 8N1. So the line splitting and baud pacing that used to live here are gone: plotq does
// flow control, and it is the only thing that should be writing to the serial port. (The
// websocketd bridge on :8080 opens the same tty; using both at once interleaves bytes.)
//
// What that changes for callers:
//
//   1. **Every job waits for a human.** plotq holds its queue on startup and after every plot.
//      A job stays pending until someone at the plotter ticks the paper/pen checklist on the
//      kiosk and taps Print. We never release the queue ourselves - that would skip the check.
//   2. **Progress is state only.** plotq reports pending -> active -> done | failed | cancelled
//      and nothing finer, so the only "how far along" we can offer is elapsed time against a
//      transfer estimate.
//   3. **The job lives on the Pi, not in our request.** Losing the connection to plotq (or the
//      browser closing) stops us *watching*; it does not stop the plot. Cancelling is an
//      explicit call.
//
// API (no auth; CORS *):
//   POST /jobs {user, name, hpgl}  -> 201 {id, printId}
//   GET  /queue.json               -> {hold, active, pending[], recent[] (newest 10)}
//   POST /jobs/:id/cancel          -> 200 {ok} | 404 if not pending/active

import { fetch } from "undici";
import { proxyAgent } from "../dispatcher.ts";
import { DEFAULT_PEN, isPenAvailable } from "./bed.ts";

/** itsaliveplot drains at 9600 8N1, i.e. 10 bits per byte on the wire. */
const BYTES_PER_SECOND = 9600 / 10;

/** The kiosk polls at this rate too. */
const POLL_INTERVAL_MS = 1_500;

const REQUEST_TIMEOUT_MS = 10_000;

/** Consecutive failed polls before we stop watching and say so. ~45s at the poll interval. */
const MAX_POLL_FAILURES = 30;

/** plotq caps request bodies at 5 MB; JSON escaping only ever grows the HP-GL. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;

export type PlotEvent =
  | { type: "submitting"; url: string }
  | { type: "queued"; id: string; bytes: number; estimateSeconds: number }
  | {
      type: "waiting";
      id: string;
      /** 1 = next to plot. */
      position: number;
      /** The queue is held: nothing starts until the operator taps Print on the kiosk. */
      hold: boolean;
    }
  | {
      type: "plotting";
      id: string;
      elapsedSeconds: number;
      estimateSeconds: number;
      paused: boolean;
    }
  | { type: "warning"; message: string }
  | { type: "notice"; message: string }
  | { type: "done"; id: string; seconds: number | null }
  | { type: "cancelled"; id: string }
  | { type: "error"; message: string; id?: string };

export interface PlotqOptions {
  /** e.g. http://plotpi.local:3001 */
  baseUrl: string;
  /** plotq's owner field: `^[A-Za-z0-9_-]+$`. */
  user: string;
  /** Display name on the kiosk, e.g. "paint-plotter-2026-12-01.hpgl". */
  name: string;
  /** Stops *watching* the job. It does not cancel it - see cancelJob. */
  signal?: AbortSignal;
  onEvent?: (event: PlotEvent) => void;
}

/* ------------------------------------------------------------------ HP-GL helpers */

/**
 * Splits a serialized plot into individual commands, `;` terminator included.
 *
 * `;` is not a reliable delimiter on its own: LB prints literal text that may contain one, and
 * is terminated by ETX instead. Handling that here means label output survives the trip even
 * though the canvas path never emits any.
 */
export function tokenizeHpgl(source: string): string[] {
  const tokens: string[] = [];
  let i = 0;

  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (i >= source.length) break;

    if (source.slice(i, i + 2).toUpperCase() === "LB") {
      const etx = source.indexOf("\x03", i);
      const end = etx === -1 ? source.length : etx + 1;
      tokens.push(source.slice(i, end));
      i = end;
      // serialize() joins on ';', so an LB is usually followed by one. ETX already
      // ended the command, so that separator is redundant - drop it.
      if (source[i] === ";") i++;
      continue;
    }

    const semi = source.indexOf(";", i);
    const end = semi === -1 ? source.length : semi;
    const command = source.slice(i, end).trim();
    if (command) tokens.push(`${command};`);
    i = semi === -1 ? source.length : semi + 1;
  }

  return tokens;
}

/**
 * Rewrites any `SP` naming a broken carousel slot onto a working one.
 *
 * This is the last point before bytes reach the machine, and unlike /api/hpgl it can be handed
 * a plot the browser didn't generate (a pasted file, an older download). The same guarantee the
 * generator makes - never ask for a pen that isn't there - therefore has to be re-made here.
 */
export function sanitizePens(hpgl: string): { hpgl: string; rewritten: number } {
  let rewritten = 0;
  const tokens = tokenizeHpgl(hpgl).map((token) => {
    const match = /^SP\s*(-?\d+)?\s*;$/i.exec(token);
    if (!match) return token;
    // Bare `SP;` returns the pen to the carousel, which needs no slot number.
    if (match[1] === undefined) return token;
    const pen = Number(match[1]);
    if (isPenAvailable(pen)) return token;
    rewritten++;
    return `SP${DEFAULT_PEN};`;
  });
  return { hpgl: tokens.join(""), rewritten };
}

/* ------------------------------------------------------------------ plotq client */

interface QueueJob {
  id: string;
  name: string;
  user: string;
}

interface QueueSnapshot {
  hold: boolean;
  active: (QueueJob & { paused: boolean }) | null;
  pending: QueueJob[];
  recent: (QueueJob & {
    state: "done" | "failed" | "cancelled";
    finished: number | string | null;
    reason: string | null;
    exitCode: number | null;
  })[];
}

export class PlotqError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

async function request(
  baseUrl: string,
  path: string,
  init: { method?: string; body?: string; signal?: AbortSignal } = {},
): Promise<{ status: number; data: any }> {
  const url = joinUrl(baseUrl, path);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      method: init.method ?? "GET",
      body: init.body,
      headers: init.body ? { "Content-Type": "application/json" } : undefined,
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      dispatcher: proxyAgent,
    });
  } catch (err) {
    if (init.signal?.aborted) throw err;
    const reason = timeout.aborted ? "timed out" : err instanceof Error ? err.message : String(err);
    throw new PlotqError(
      `Could not reach the plot queue at ${baseUrl} (${reason}). Is the Pi awake and is ` +
        `\`systemctl status plotq\` running?`,
    );
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  return { status: res.status, data };
}

/** Queues a plot. Resolves with plotq's job id. */
export async function submitJob(
  hpgl: string,
  options: Pick<PlotqOptions, "baseUrl" | "user" | "name" | "signal">,
): Promise<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(options.user)) {
    throw new PlotqError(`plotq user "${options.user}" may only use letters, digits, _ and -`);
  }
  const body = JSON.stringify({ user: options.user, name: options.name, hpgl });
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
    throw new PlotqError("This plot is larger than the queue's 5 MB limit.");
  }
  const { status, data } = await request(options.baseUrl, "/jobs", {
    method: "POST",
    body,
    signal: options.signal,
  });
  if (status !== 201 || typeof data?.id !== "string") {
    throw new PlotqError(
      `The plot queue refused the job: ${data?.error ?? `HTTP ${status}`}`,
      status,
    );
  }
  return data.id;
}

/**
 * Cancels a pending or active job. A running plot stops within about a second: plotq kills the
 * feed, tells the plotter to discard its buffer, lifts the pen and parks it.
 *
 * Resolves false if plotq no longer has the job pending or active (already finished, or
 * already cancelled).
 */
export async function cancelJob(baseUrl: string, id: string): Promise<boolean> {
  const { status, data } = await request(baseUrl, `/jobs/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  });
  if (status === 200) return true;
  if (status === 404) return false;
  throw new PlotqError(`Could not cancel job ${id}: ${data?.error ?? `HTTP ${status}`}`, status);
}

export async function getQueue(baseUrl: string, signal?: AbortSignal): Promise<QueueSnapshot> {
  const { status, data } = await request(baseUrl, "/queue.json", { signal });
  if (status !== 200 || !data || !Array.isArray(data.pending) || !Array.isArray(data.recent)) {
    throw new PlotqError(`Unexpected reply from the plot queue: HTTP ${status}`, status);
  }
  return data as QueueSnapshot;
}

/** Turns plotq's (state, reason, exitCode) for a failed job into something a person can act on. */
export function describeFailure(reason: string | null, exitCode: number | null): string {
  if (reason === "stalled") {
    return "The plotter took nothing for 30 minutes, so the queue gave up. Check for a jam or no paper.";
  }
  if (reason === "interrupted") return "The plot queue restarted in the middle of this plot.";
  if (reason) return `The plot was stopped on the Pi (${reason}).`;
  if (exitCode === 5) {
    return "The plotter didn't answer. Is it switched on and plugged into the Pi?";
  }
  return `The plot failed on the Pi (exit code ${exitCode ?? "unknown"}). The job log is in ~/plotq-data/logs/ on the Pi.`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Queues a plot and reports on it until it finishes, fails or is cancelled.
 *
 * Resolves once the job has ended, or once `signal` aborts (the job carries on without us).
 * Rejects only if submitting fails; problems after that arrive as `error` events, because by
 * then the job exists on the Pi whatever happens to us.
 */
export async function plotHpgl(hpgl: string, options: PlotqOptions): Promise<void> {
  const { baseUrl, signal } = options;
  const emit = options.onEvent ?? (() => {});

  if (hpgl.trim().length === 0) throw new PlotqError("Nothing to plot");

  const bytes = Buffer.byteLength(hpgl);
  // A floor, not a forecast: the pen is usually slower than the wire.
  const estimateSeconds = bytes / BYTES_PER_SECOND;

  emit({ type: "submitting", url: baseUrl });
  const id = await submitJob(hpgl, options);
  emit({ type: "queued", id, bytes, estimateSeconds });

  let lastWaiting = "";
  let lastPaused: boolean | null = null;
  let activeSince: number | null = null;
  let failures = 0;

  while (!signal?.aborted) {
    let queue: QueueSnapshot;
    try {
      queue = await getQueue(baseUrl, signal);
      if (failures > 0) emit({ type: "notice", message: "Back in touch with the plot queue." });
      failures = 0;
    } catch (err) {
      if (signal?.aborted) return;
      failures++;
      if (failures === 1) {
        emit({
          type: "warning",
          message: "Lost touch with the plot queue - still trying. The plot itself is unaffected.",
        });
      }
      if (failures >= MAX_POLL_FAILURES) {
        emit({
          type: "error",
          id,
          message:
            `Stopped watching job ${id}: ${err instanceof Error ? err.message : err} ` +
            `It may still plot - check the kiosk at ${joinUrl(baseUrl, "/kiosk.html")}.`,
        });
        return;
      }
      await sleep(POLL_INTERVAL_MS, signal);
      continue;
    }

    const pendingIndex = queue.pending.findIndex((job) => job.id === id);
    const finished = queue.recent.find((job) => job.id === id);

    if (finished) {
      if (finished.state === "done") {
        emit({
          type: "done",
          id,
          seconds: activeSince === null ? null : (Date.now() - activeSince) / 1000,
        });
      } else if (finished.state === "cancelled") {
        emit({ type: "cancelled", id });
      } else {
        emit({ type: "error", id, message: describeFailure(finished.reason, finished.exitCode) });
      }
      return;
    }

    if (queue.active?.id === id) {
      activeSince ??= Date.now();
      const paused = Boolean(queue.active.paused);
      if (lastPaused !== null && paused !== lastPaused) {
        emit({
          type: "notice",
          message: paused
            ? "The operator paused the plot."
            : "The operator resumed the plot.",
        });
      }
      lastPaused = paused;
      emit({
        type: "plotting",
        id,
        elapsedSeconds: (Date.now() - activeSince) / 1000,
        estimateSeconds,
        paused,
      });
    } else if (pendingIndex !== -1) {
      const position = pendingIndex + 1;
      const key = `${position}:${queue.hold}`;
      if (key !== lastWaiting) {
        lastWaiting = key;
        emit({ type: "waiting", id, position, hold: queue.hold });
      }
    } else {
      // Not pending, not active, not among the 10 newest finished. plotq enqueues before it
      // answers the POST, so this isn't a race with submission; it would take ten other jobs
      // finishing between two polls to push ours out of `recent`. In practice: plotq lost it.
      emit({
        type: "error",
        id,
        message: `Job ${id} is no longer in the plot queue, so its outcome is unknown. Check the kiosk.`,
      });
      return;
    }

    await sleep(POLL_INTERVAL_MS, signal);
  }
}
