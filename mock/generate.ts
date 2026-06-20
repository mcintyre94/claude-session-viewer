// Mock event source. POSTs a canned sequence of hook-shaped payloads to
// /ingest with realistic delays, simulating 2–3 concurrent sessions whose
// events interleave — so the whole canvas works before any real hook exists.
//
//   npm run dev   # terminal 1: relay
//   npm run mock  # terminal 2: this
//
// While it runs, verify late-join replay two ways:
//   • open a second browser tab partway through, and
//   • refresh an existing tab mid-run.
// Both should rebuild the current state, not start empty.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PORT = Number(process.env.PORT ?? 4000);
const INGEST = `http://localhost:${PORT}/ingest`;
const __dirname = dirname(fileURLToPath(import.meta.url));

interface MockStep {
  after: number; // ms to wait before sending this event
  payload: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const raw = await readFile(join(__dirname, "sample.json"), "utf8");
  const steps: MockStep[] = JSON.parse(raw);

  console.log(`Replaying ${steps.length} mock events → ${INGEST}\n`);

  for (const step of steps) {
    await sleep(step.after);
    const name = String(step.payload.hook_event_name);
    const sid = String(step.payload.session_id ?? "").slice(0, 8);
    try {
      await fetch(INGEST, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(step.payload),
      });
      console.log(`▶ ${name.padEnd(14)} ${sid}`);
    } catch (err) {
      console.error(
        `\nCould not reach the relay at ${INGEST}.\n` +
          `Is it running?  ->  npm run dev\n`,
      );
      process.exit(1);
    }
  }

  console.log(`\nDone. Panels stay up (this is a demo — stale beats disappearing).`);
}

main();
