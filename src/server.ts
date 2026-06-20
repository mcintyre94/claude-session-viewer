// Relay server: turns one-shot, fire-and-forget hook POSTs into a continuous
// chunked text/html stream that the canvas pipes straight into the DOM.
//
//   hook POST → /ingest → append to in-memory log → renderEvent → broadcast
//   browser  → /stream → replay whole log, then tail live broadcasts
//
// No database. The log is an in-memory array that lives for the relay's
// lifetime — enough to survive page refresh and late joiners (both re-replay),
// which is the property that makes the demo feel solid. Only a relay *restart*
// loses history, which is a non-issue for a demo.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize } from "node:path";
import { renderEvent, newContext, type LoggedEvent } from "./renderer.ts";

const PORT = Number(process.env.PORT ?? 4000);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, "..", "public");

// --- 1a. Event log (in-memory) --------------------------------------------
const log: LoggedEvent[] = [];
let seq = 0;

// Live subscribers (open /stream responses) and the shared context describing
// what those already-connected clients have seen. Because replay reconstructs
// exactly the live DOM state, every connected client is always in the same
// context, so a single shared live context renders correctly for all of them.
const subscribers = new Set<ServerResponse>();
const liveCtx = newContext();

function broadcast(chunks: string[]): void {
  if (chunks.length === 0) return;
  const data = chunks.join("");
  for (const res of subscribers) {
    res.write(data);
  }
}

// --- helpers ---------------------------------------------------------------
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      body += c;
      if (body.length > 5_000_000) req.destroy(); // crude guard
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

// Defensively pull the session id and event name out of a hook payload.
function extractMeta(payload: any): { sessionId: string; eventName: string } {
  const sessionId = String(payload?.session_id ?? payload?.sessionId ?? "unknown");
  const eventName = String(
    payload?.hook_event_name ?? payload?.hookEventName ?? payload?.event ?? "Unknown",
  );
  return { sessionId, eventName };
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

// --- routes ----------------------------------------------------------------
async function handleIngest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Respond fast and never block — Claude Code waits on the hook to return.
  let payload: any = {};
  try {
    const raw = await readBody(req);
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    // Keep going with an empty payload rather than failing the hook.
    payload = {};
  }

  const { sessionId, eventName } = extractMeta(payload);
  const ev: LoggedEvent = {
    seq: seq++,
    sessionId,
    eventName,
    payload, // stored verbatim
    receivedAt: Date.now(),
  };
  log.push(ev);

  // Render against the shared live context and broadcast to every open stream.
  try {
    broadcast(renderEvent(ev, liveCtx));
  } catch (err) {
    console.error("renderEvent failed (event still logged):", err);
  }

  console.log(`◀ ${eventName.padEnd(14)} ${sessionId.slice(0, 8)} (seq ${ev.seq})`);
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end();
}

function handleStream(req: IncomingMessage, res: ServerResponse): void {
  // Long-lived chunked text/html. NOT SSE — `data:` framing would land as
  // literal text in the DOM. Disable buffering/compression on this route.
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    Connection: "keep-alive",
  });

  // The whole synchronous block below runs without an `await`, so on Node's
  // single-threaded loop no /ingest can interleave between replay and
  // subscribe — the client can neither miss nor double-receive an event.
  const replayCtx = newContext();
  for (const ev of log) {
    try {
      const chunks = renderEvent(ev, replayCtx);
      if (chunks.length) res.write(chunks.join(""));
    } catch (err) {
      console.error("replay render failed:", err);
    }
  }
  subscribers.add(res);

  const drop = () => subscribers.delete(res);
  req.on("close", drop);
  res.on("error", drop);

  console.log(`▶ client connected (${subscribers.size} open, replayed ${log.length} events)`);
}

async function handleStatic(pathname: string, res: ServerResponse): Promise<void> {
  const rel = pathname === "/" ? "/index.html" : pathname;
  // Prevent path traversal: resolve under PUBLIC_DIR only.
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const data = await readFile(filePath);
    const ext = filePath.slice(filePath.lastIndexOf("."));
    res.writeHead(200, { "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const { pathname } = url;

  if (req.method === "POST" && pathname === "/ingest") return handleIngest(req, res);
  if (req.method === "GET" && pathname === "/stream") return handleStream(req, res);
  if (req.method === "GET") return handleStatic(pathname, res);

  res.writeHead(405, { "Content-Type": "text/plain" }).end("Method Not Allowed");
});

server.listen(PORT, () => {
  console.log(`\n  Claude session canvas relay`);
  console.log(`  ├─ canvas   http://localhost:${PORT}/`);
  console.log(`  ├─ stream   http://localhost:${PORT}/stream`);
  console.log(`  └─ ingest   POST http://localhost:${PORT}/ingest\n`);
});
