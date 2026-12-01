#!/usr/bin/env -S npx tsx
// Queues a .hpgl file on the plotter Pi's print queue (plotq), without the browser.
//
//   npm run plot -- drawing.hpgl
//   PLOTQ_URL=http://plotpi.local:3001 PLOTQ_USER=me npm run plot -- drawing.hpgl
//
// The job waits until someone at the plotter checks the paper and pens on the kiosk and taps
// Print. Ctrl-C cancels the job (lifting and parking the pen if it has started).

import fs from "node:fs";
import path from "node:path";
import { cancelJob, plotHpgl, sanitizePens } from "./hpg1/plotter-link.ts";

const file = process.argv[2];
const baseUrl = process.env.PLOTQ_URL ?? "http://plotpi.ts.batchmate.cloud:3001";
const user = process.env.PLOTQ_USER ?? "disco";

if (!file) {
  console.error("usage: [PLOTQ_URL=http://<pi>:3001] [PLOTQ_USER=name] npm run plot -- <file.hpgl>");
  process.exit(2);
}

const { hpgl, rewritten } = sanitizePens(fs.readFileSync(file, "utf8"));
if (rewritten > 0)
  console.error(`note: moved ${rewritten} pen selection(s) off broken carousel slots`);

let jobId: string | null = null;
let cancelling = false;
process.on("SIGINT", () => {
  if (!jobId || cancelling) process.exit(130);
  cancelling = true;
  console.error(`\ncancelling job ${jobId}... (Ctrl-C again to stop waiting)`);
  cancelJob(baseUrl, jobId).catch((err) => console.error(err.message));
});

let failed = false;

async function main() {
  await plotHpgl(hpgl, {
    baseUrl,
    user,
    name: path.basename(file!),
    onEvent: (event) => {
      switch (event.type) {
        case "queued":
          jobId = event.id;
          console.error(`queued as ${event.id} (${event.bytes} bytes)`);
          return;
        case "waiting":
          console.error(
            event.hold
              ? `#${event.position} in line - waiting for the operator to tap Print on the kiosk`
              : `#${event.position} in line`,
          );
          return;
        case "plotting":
          process.stderr.write(
            `\r${event.paused ? "paused" : "plotting"} - ${Math.round(event.elapsedSeconds)}s   `,
          );
          return;
        case "error":
          failed = true;
          break;
      }
      process.stderr.write(`\r${JSON.stringify(event)}\n`);
    },
  });
}

main()
  .then(() => process.exit(failed ? 1 : 0))
  .catch((err) => {
    console.error(`\n${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
