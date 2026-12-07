// Plot-time estimate, from the HP-GL that will actually be sent.
//
// How plots really run (measured from plotq's job log and start/finish times on the Pi):
// itsaliveplot folds the file into 60-byte lines and the ColorPro's input buffer holds only
// 60 bytes, so it sends one chunk, then polls `ESC.B` with a 0.1s sleep until the buffer has
// drained, then sends the next. Every real job so far - a 1 KB test file and a 66 KB drawing
// with 5,000 moves - came out at ~0.32s per 60-byte chunk, regardless of how far the pen went.
// That's the same signal plot.recurse.com uses: it counts lines fed, not millimetres.
//
// So each chunk costs whichever is slower: that floor, or the pen actually moving through the
// commands that end in it (which wins for long straight lines). Pen changes add a carousel
// swap on top.
//
// The constants are a least-squares fit to plotq's history (`started`/`finished` in
// ~/plotq-data/plotq.db on the Pi, Dec 2026): within 2% on a 66 KB freehand drawing and on two
// small sketches; a 1 KB shapes test runs ~40% faster than predicted. Pen changes aren't in that
// history (every job so far used one pen), so PEN_CHANGE_S is a guess. If plotq's feeder or the
// plotter's buffer changes (a Graphics Enhancement Cartridge enlarges the buffer), re-fit.

import { UNITS_PER_MM } from "./bed.ts";
import { tokenizeHpgl } from "./plotter-link.ts";

/** itsaliveplot's `fold -w60`, and the plotter's 60-byte buffer. */
const CHUNK_BYTES = 60;
/** Least a chunk takes: sending it, the plotter draining it, and the 0.1s poll loop. */
const CHUNK_FLOOR_S = 0.26;
/** Fitted average pen speed. The 7440A tops out at 381 mm/s, but rarely gets there. */
const MAX_SPEED_MM_S = 250;
/** Per move: acceleration and deceleration. */
const VECTOR_OVERHEAD_S = 0.05;
/** Each pen lift or pen drop. */
const PEN_LIFT_S = 0.02;
/** Initialising and picking up the first pen. */
const STARTUP_S = 2.5;
/** Carousel swap: put the pen back, rotate, pick up the next. Not yet measured. */
const PEN_CHANGE_S = 5;

export interface PlotEstimate {
  /** Best guess at wall-clock plotting time. */
  seconds: number;
  /** 60-byte chunks the feeder sends. */
  chunks: number;
  /** Pen-down distance. */
  drawMM: number;
  /** Pen-up travel between strokes. */
  travelMM: number;
  vectors: number;
  penLifts: number;
  penChanges: number;
}

export function estimatePlot(hpgl: string): PlotEstimate {
  let x = 0;
  let y = 0;
  let penDown = false;
  let relative = false;
  let pen = 0;
  let speedMMs = MAX_SPEED_MM_S;

  let drawMM = 0;
  let travelMM = 0;
  let vectors = 0;
  let penLifts = 0;
  let penChanges = 0;

  // Machine time attributed to the chunk each command finishes in.
  const motionByChunk = new Map<number, number>();
  let offset = 0;
  let chunk = 0;
  const spend = (seconds: number) =>
    motionByChunk.set(chunk, (motionByChunk.get(chunk) ?? 0) + seconds);

  const setPen = (down: boolean) => {
    if (down !== penDown) {
      penLifts++;
      spend(PEN_LIFT_S);
    }
    penDown = down;
  };

  for (const token of tokenizeHpgl(hpgl)) {
    // tokenizeHpgl skips whitespace between commands; close enough for byte offsets.
    offset += Buffer.byteLength(token);
    chunk = Math.floor(Math.max(0, offset - 1) / CHUNK_BYTES);

    const command = token.replace(/;$/, "").trim();
    const op = command.slice(0, 2).toUpperCase();
    const rest = command.slice(2).trim();

    switch (op) {
      case "IN":
        setPen(false);
        relative = false;
        speedMMs = MAX_SPEED_MM_S;
        continue;
      case "VS": {
        // VS with no value resets to the default; VSs,n sets pen n only - treated as global.
        const cmPerS = Number(rest.split(/[\s,]+/)[0]);
        speedMMs =
          rest && Number.isFinite(cmPerS) && cmPerS > 0
            ? Math.min(MAX_SPEED_MM_S, cmPerS * 10)
            : MAX_SPEED_MM_S;
        continue;
      }
      case "SP": {
        const next = Number(rest) || 0;
        // SP0 just puts the pen away; only a real swap costs a carousel cycle.
        if (next !== pen && next > 0 && pen > 0) {
          penChanges++;
          spend(PEN_CHANGE_S);
        }
        setPen(false);
        pen = next;
        continue;
      }
      case "PU":
        setPen(false);
        break;
      case "PD":
        setPen(true);
        break;
      case "PA":
        relative = false;
        break;
      case "PR":
        relative = true;
        break;
      default:
        continue;
    }

    const coords = rest ? rest.split(/[\s,]+/).filter(Boolean).map(Number) : [];
    for (let i = 0; i + 1 < coords.length; i += 2) {
      const cx = coords[i];
      const cy = coords[i + 1];
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) break;
      const nx = relative ? x + cx : cx;
      const ny = relative ? y + cy : cy;
      const mm = Math.hypot(nx - x, ny - y) / UNITS_PER_MM;
      x = nx;
      y = ny;
      if (mm === 0) continue;
      vectors++;
      if (penDown) drawMM += mm;
      else travelMM += mm;
      spend(mm / (penDown ? speedMMs : MAX_SPEED_MM_S) + VECTOR_OVERHEAD_S);
    }
  }

  const chunks = hpgl.trim() ? Math.ceil(Buffer.byteLength(hpgl) / CHUNK_BYTES) : 0;
  let seconds = chunks > 0 ? STARTUP_S : 0;
  for (let c = 0; c < chunks; c++) {
    seconds += Math.max(CHUNK_FLOOR_S, motionByChunk.get(c) ?? 0);
  }

  return { seconds, chunks, drawMM, travelMM, vectors, penLifts, penChanges };
}
