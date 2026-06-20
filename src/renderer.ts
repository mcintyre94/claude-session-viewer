// The core: a *pure* render function that turns one logged hook event into zero
// or more HTML chunks. The chunks are `<template for="…">` patches that route
// themselves to `<?marker name="…">` insertion points in the canvas DOM.
//
// Replay (rebuilding a late joiner) and live broadcast both go through this same
// function with the same kind of `RenderContext`, so a client that connects late
// ends up in exactly the same DOM state as one connected the whole time.

export interface LoggedEvent {
  seq: number; // monotonic counter, assigned on ingest
  sessionId: string;
  eventName: string; // e.g. PostToolUse, SessionStart, Stop
  payload: any; // raw hook JSON, stored verbatim
  receivedAt: number; // Date.now()
}

// Per-stream state: which session ids have already had a panel scaffolded.
// `renderEvent` mutates this so the *first* sighting of a session emits a panel
// and later events for it only append rows.
export interface RenderContext {
  seenSessions: Set<string>;
}

export function newContext(): RenderContext {
  return { seenSessions: new Set() };
}

// ---------------------------------------------------------------------------
// Escaping — the single most important correctness detail in this file.
//
// The structural bits (<template>, <?marker>, element tags) are emitted by *us*
// literally. Every value that originates from the *session* (file paths, command
// text, tool output, even the session id) MUST be escaped, because a payload
// containing `</template>` or `<script>` would otherwise break the parser. This
// is the concrete meaning of the "Unsafe" in streamAppendHTMLUnsafe: the browser
// won't sanitise for us (and must not — its sanitiser would strip our processing
// instructions), so sanitisation is our job.
function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function truncate(text: string, max: number): string {
  const t = text.replaceAll(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// A short, stable, human-friendly label for a session id.
function shortId(sessionId: string): string {
  return sessionId.length > 8 ? sessionId.slice(0, 8) : sessionId;
}

// Marker names are matched globally, so per-session names are unambiguous.
// Use the *full* session id (not the short label) to avoid collisions.
function feedMarker(sessionId: string): string {
  return `feed-${sessionId}`;
}

// ---------------------------------------------------------------------------
// Summaries — a one-line, escaped description of what a tool call did.
// Read defensively from tool_input; fall back to a generic JSON snippet so an
// unexpected shape degrades to a still-useful row rather than crashing ingest.
function summarizeTool(toolName: string, input: any): string {
  const i = input ?? {};
  switch (toolName) {
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "Read":
      return i.file_path ?? i.notebook_path ?? "";
    case "Bash":
    case "BashOutput":
      return truncate(String(i.command ?? i.description ?? ""), 80);
    case "Grep":
      return truncate(`/${i.pattern ?? ""}/ ${i.path ?? ""}`, 80);
    case "Glob":
      return truncate(String(i.pattern ?? ""), 80);
    case "WebFetch":
      return truncate(String(i.url ?? ""), 80);
    case "WebSearch":
      return truncate(String(i.query ?? ""), 80);
    case "Task":
      return truncate(String(i.description ?? i.subagent_type ?? ""), 80);
    case "TodoWrite":
      return Array.isArray(i.todos) ? `${i.todos.length} todos` : "";
    default: {
      // Unknown tool: surface whatever scalar fields exist, generically.
      const guess = i.file_path ?? i.path ?? i.command ?? i.url ?? i.query ?? i.pattern;
      if (typeof guess === "string") return truncate(guess, 80);
      return truncate(JSON.stringify(i), 80);
    }
  }
}

// ---------------------------------------------------------------------------
// Panel scaffold — emitted the first time a session id is seen (via *any*
// event). Targets the top-level `sessions` marker and re-emits it so the next
// session's panel appends after this one. The feed marker inside becomes a live
// insertion point that later PostToolUse rows patch.
function panelScaffold(ev: LoggedEvent): string {
  const sid = ev.sessionId;
  const cwd = ev.payload?.cwd ?? "";
  const model = ev.payload?.model ?? "";
  return (
    `<template for="sessions">` +
    `<section class="panel" data-session="${esc(sid)}">` +
    `<header>` +
    `<span class="dot live"></span>` +
    `<strong title="${esc(sid)}">${esc(shortId(sid))}</strong>` +
    `<span class="cwd" title="${esc(cwd)}">${esc(cwd)}</span>` +
    (model ? `<span class="model">${esc(model)}</span>` : "") +
    `<span class="status">working…</span>` +
    `</header>` +
    `<ol class="feed"><?marker name="${esc(feedMarker(sid))}"></ol>` +
    `</section>` +
    `<?marker name="sessions">` + // so the next session's panel appends after
    `</template>`
  );
}

// Append a row into a session's feed, re-emitting the feed marker so the next
// row appends after it.
function feedRow(sessionId: string, inner: string): string {
  const marker = feedMarker(sessionId);
  return (
    `<template for="${esc(marker)}">` +
    inner +
    `<?marker name="${esc(marker)}">` +
    `</template>`
  );
}

// ---------------------------------------------------------------------------
// The render function. `ctx` is mutated to record first-sightings.
export function renderEvent(ev: LoggedEvent, ctx: RenderContext): string[] {
  const chunks: string[] = [];

  // Lazy panel creation: first sighting of a session id, on *any* event, makes
  // the panel. We never depend on SessionStart arriving first (or at all).
  if (!ctx.seenSessions.has(ev.sessionId)) {
    ctx.seenSessions.add(ev.sessionId);
    chunks.push(panelScaffold(ev));
  }

  switch (ev.eventName) {
    case "SessionStart":
      // Panel scaffold (above) already covers v1. Metadata like cwd/model is
      // pulled from whichever event was first-seen, which is good enough.
      break;

    case "PostToolUse": {
      const tool = String(ev.payload?.tool_name ?? "tool");
      const summary = summarizeTool(tool, ev.payload?.tool_input);
      chunks.push(
        feedRow(
          ev.sessionId,
          `<li class="row done"><span class="tool">${esc(tool)}</span> ${esc(summary)}</li>`,
        ),
      );
      break;
    }

    case "Stop":
      // Fires at the end of *every* turn, not at session end — append a subtle
      // divider, keep the panel.
      chunks.push(feedRow(ev.sessionId, `<li class="row idle">— idle —</li>`));
      break;

    case "SessionEnd":
      chunks.push(feedRow(ev.sessionId, `<li class="row ended">session ended</li>`));
      break;

    default:
      // Unrecognised event: don't drop it. The raw payload is already in the
      // log; surface a generic row so the panel reflects that something happened.
      chunks.push(
        feedRow(
          ev.sessionId,
          `<li class="row done"><span class="tool">${esc(ev.eventName)}</span></li>`,
        ),
      );
      break;
  }

  return chunks;
}
