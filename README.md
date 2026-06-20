# Live Claude Code session canvas

A prototype that demos Chrome's **declarative partial updates** (out-of-order HTML
streaming) by visualising live Claude Code sessions. A static page starts empty and
self-populates: one panel per active session, each filling with activity as Claude
works — all driven by the server, with effectively no client-side routing JS.

The whole point: **the client is a single stream pipe.** The server emits
`<template for="…">` chunks; the browser places them at matching `<?marker name="…">`
insertion points. No framework, no DOM diffing, no per-element `querySelector` wiring.

```
Claude Code session(s) ──HTTP hook POST──▶ Relay server ──chunked text/html──▶ Static canvas
   (PostToolUse, Stop,      (one POST          (in-memory log               (one streamAppend
    SessionStart, …)         per event)         + render + broadcast)         pipe, no routing JS)
```

---

## ⚠️ Hard prerequisite: Chrome 148+ with experimental web features

This relies on two **experimental** APIs and will not work without them:

1. Use **Chrome 148 or newer**.
2. Open `chrome://flags/#enable-experimental-web-platform-features`, set it to
   **Enabled**, and relaunch.

If the flag is off, the page shows an instruction banner instead of failing silently
(it feature-detects `Element.prototype.streamAppendHTMLUnsafe`).

**Do not use the `html-setters-polyfill`.** It buffers instead of streaming, which makes
panels pop in fully-formed at the end and destroys the entire effect.

---

## Run the demo (no Claude Code needed)

Requires **Node ≥ 23.6** (runs TypeScript directly — no build step, zero dependencies).

```bash
npm run dev    # terminal 1 — relay on http://localhost:4000
npm run mock   # terminal 2 — replays a canned 3-session sequence into /ingest
```

Open <http://localhost:4000> in Chrome (with the flag on). Three panels appear and fill
with interleaved activity.

### Verify late-join replay (the property that makes it feel solid)

While `npm run mock` is running:

- **Open a second tab** partway through → it rebuilds the current state, not empty.
- **Refresh** a tab mid-run → same; it re-replays history then tails live.

This works because the relay keeps an in-memory log and replays it through the *same*
render function used for live events, so a late joiner lands in exactly the same DOM
state as a client connected the whole time. (Only a relay **restart** loses history —
fine for a demo.)

---

## Wire a real Claude Code session

Copy [`.claude/settings.json`](.claude/settings.json) into your project's `.claude/`
(or merge into `~/.claude/settings.json`), keep the relay running, and start a Claude
Code session in that project. Panels appear live as it works.

```jsonc
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "http", "url": "http://localhost:4000/ingest" }] }],
    "PostToolUse":  [{ "matcher": "*", "hooks": [{ "type": "http", "url": "http://localhost:4000/ingest" }] }],
    "Stop":         [{ "hooks": [{ "type": "http", "url": "http://localhost:4000/ingest" }] }],
    "SessionEnd":   [{ "hooks": [{ "type": "http", "url": "http://localhost:4000/ingest" }] }]
  }
}
```

> **Note on the config shape.** HTTP hooks use the nested form
> (`{ "matcher": …, "hooks": [{ "type": "http", "url": … }] }`), per the
> [hooks reference](https://code.claude.com/docs/en/hooks). The hook POSTs the event's
> JSON as the request body straight to the relay.

**Caveats:**

- If Claude Code runs sandboxed, HTTP hooks route through the sandbox — make sure
  `localhost:4000` is reachable from it (or run without sandbox for the demo).
- Confirm event names / config shape against the current hooks reference before
  relying on them.

---

## How it works (the APIs being demoed)

- **Out-of-order streaming** — `<?marker name="x">` processing instructions are named
  insertion points. A `<template for="x">` streamed in later routes its content to that
  marker (inserted *before* it; the marker stays). A patch re-emits its own marker at the
  end so the *next* patch appends after it — this is how a list grows incrementally.
- **Streaming insertion** — `element.streamAppendHTMLUnsafe()` returns a writable stream;
  `<template for>` chunks written into it route to matching markers among descendants.
  The **Unsafe** variant is required to preserve our `<template>`/`<?marker>` machinery
  (the default sanitiser strips processing instructions). `runScripts` stays `false`.

Because the browser won't sanitise for us, **every value originating from a session**
(file paths, commands, output, even the session id) is HTML-escaped server-side before
interpolation — otherwise a payload containing `</template>` would break the parser.

---

## Architecture

### Relay server — [`src/server.ts`](src/server.ts), [`src/renderer.ts`](src/renderer.ts)

- **`POST /ingest`** — raw hook JSON in the body. Appends a `LoggedEvent` to the in-memory
  log, renders it to HTML chunks, broadcasts to every open stream, and responds `200`
  immediately. **Never blocks the hook** (Claude Code waits on it).
- **`GET /stream`** — long-lived **chunked `text/html`** (not SSE — `data:` framing would
  land as literal text in the DOM). Replays the whole log through `renderEvent`, then
  registers as a live subscriber. Replay + live share one render path, so they converge.
- **`GET /`** — serves the static canvas.

`renderEvent(event, ctx) → string[]` is a pure function. `ctx` tracks which session ids
have been scaffolded *for the stream being written*, so the first sighting of a session
(via **any** event — panels are created lazily, never depending on `SessionStart`) emits a
panel, and later events only append feed rows. `Stop` appends an `— idle —` divider and
keeps the panel (it fires at the end of *every* turn). `SessionEnd` marks the panel ended
but keeps it visible.

### Static canvas — [`public/index.html`](public/index.html), [`public/styles.css`](public/styles.css)

Essentially the entire client:

```js
if (!Element.prototype.streamAppendHTMLUnsafe) {
  showFlagBanner();
} else {
  const root = document.getElementById("sessions-root");
  const res = await fetch("/stream");
  res.body
    .pipeThrough(new TextDecoderStream())
    .pipeTo(root.streamAppendHTMLUnsafe()); // server chunks route themselves
}
```

No event handlers, no routing, no diffing.

### Mock source — [`mock/generate.ts`](mock/generate.ts), [`mock/sample.json`](mock/sample.json)

A recorded sequence of three interleaved sessions, POSTed to `/ingest` with realistic
delays.

---

## Scope (v1)

In: lazy panels, `PostToolUse` feed rows, `Stop` idle dividers, `SessionEnd` ended state,
log + late-join replay, mock generator, feature-detect banner.

Not in this version (stretch goals): subagent lanes for visibly out-of-order
`SubagentStop` events, pending→done row flips, and live status/counter badges (the last
two need a small JS-setter exception to the pure-pipe model — append markers can't cleanly
*replace* a value).

Non-goals: auth, persistence beyond the process, non-Chrome support, reconstructing
Claude's prose narration (hooks give structural events, not the assistant's text).
