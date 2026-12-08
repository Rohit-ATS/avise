/**
 * The page: one HTML document, with its stylesheet inside it.
 *
 * No framework, no build step, no bundler, no CDN, no npm. What the browser
 * loads is this document and four ES modules, and all four are `tsc`'s output
 * for files in this package — `activity.js`, `visual.js`, `attention.js` and
 * `page.js`, served straight from `dist/`. The first three import nothing at
 * all, which is what makes that work: a module with no imports needs no
 * resolver, so the compiler's output is already valid in a browser.
 *
 * That is also the answer to the obvious temptation. The derived activity
 * model has to run in the page, and the page cannot be bundled; the lazy way
 * out is to write the model twice — once in TypeScript for the tests and once
 * in a `<script>` for the browser — and then spend the rest of the project
 * keeping two copies of the same seven states in step. Serving the compiled
 * module means the code the browser runs is byte-for-byte the code the tests
 * run. There is one implementation, and `activity.test.ts` tests it.
 *
 * **Layout.** The timeline is the main panel, the fleet is a strip above it,
 * and Needs Attention is a rail beside both. That is not the order these were
 * designed in: rooms were, and they lost the scale test. See the README.
 *
 * This file holds only the shell and the stylesheet. Everything that draws is
 * in `page.ts`, as ordinary type-checked TypeScript, for the same reason: a
 * few hundred lines of DOM code inside a template literal is a few hundred
 * lines nothing checks.
 */

export interface PageOptions {
  /**
   * Where the ledger being shown lives, for the header. A path for a local
   * ledger, a URL for a relay. Shown verbatim, so a reader is never in doubt
   * about which fleet they are looking at — which matters most in the case
   * this view exists for, two machines on one relay.
   */
  readonly source: string;
  /** False for a relay-backed dash, where arbitration cannot be offered. */
  readonly canArbitrate: boolean;
  /** Why not, shown in place of the buttons. */
  readonly arbitrateNote: string;
  /** Prefix the modules and API are served under. Normally empty. */
  readonly base?: string;
}

/** The modules the page imports, relative to the page. */
export const PAGE_MODULES = ['activity.js', 'visual.js', 'attention.js', 'page.js'] as const;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** JSON safe to embed in a `<script>`, with `</` sequences neutralised. */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

const STYLE = `
:root {
  color-scheme: dark;
  --bg: #0e1116;
  --panel: #161b22;
  --panel-2: #1c232c;
  --line: #2b333d;
  --ink: #e6edf3;
  --ink-dim: #8d99a6;
  --ink-faint: #5c6773;
  --danger: #f85149;
  --danger-dim: #6e2a27;
  --warn: #d29922;
  --ok: #3fb950;
  --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  height: 100%;
  background: var(--bg);
  color: var(--ink);
  font: 13px/1.5 var(--mono);
}

body {
  display: grid;
  grid-template-rows: auto auto 1fr;
  height: 100vh;
}

[hidden] { display: none !important; }

/* ------------------------------------------------------------------ header */

header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 18px;
  padding: 9px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
header .brand { font-weight: 700; letter-spacing: 0.04em; }
header .source { color: var(--ink-dim); overflow-wrap: anywhere; }
header .counts { margin-left: auto; display: flex; gap: 16px; color: var(--ink-dim); }
header .counts b { color: var(--ink); font-weight: 600; }
header .counts .alarm b { color: var(--danger); }
header .stale { color: var(--warn); }

#error {
  padding: 7px 16px;
  background: var(--danger-dim);
  color: var(--ink);
  font-size: 12px;
}

/* ------------------------------------------------------------------- fleet */

/* The strip. Every registered agent, whether or not it holds anything — a
   blocked agent holds nothing by definition, and it is the one most likely to
   need a person. */
#fleet {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
#fleet .none { color: var(--ink-faint); }

.agent {
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--panel-2);
  padding: 7px 10px 8px;
  min-width: 215px;
  flex: 0 1 260px;
}
.agent.needs { border-color: var(--danger-dim); }
.agent .top { display: flex; align-items: center; gap: 7px; }
.agent .name { font-weight: 700; }
.agent .state { color: var(--ink-dim); }
.agent .state.bad { color: var(--danger); }
.agent .since { margin-left: auto; color: var(--ink-faint); font-size: 11px; }
.agent .scopes { margin-top: 5px; display: grid; gap: 3px; }
.agent .nothing { color: var(--ink-faint); font-size: 11px; margin-top: 4px; }

/* One held scope: the lease ring, then the key, then what is left of it. */
.scope { display: flex; align-items: center; gap: 7px; font-size: 11px; }
.scope .key { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scope .key .dir { color: var(--ink-faint); }
.scope .key .leaf { color: var(--ink-dim); }
.scope.contested .key .leaf { color: var(--danger); font-weight: 700; }
.scope .left { margin-left: auto; color: var(--ink-faint); white-space: nowrap; }
.scope .left.lapsed { color: var(--danger); }
.scope .flag { color: var(--danger); font-weight: 700; }

/* The countdown ring. Faded in proportion to what is left, so a stale claim
   stops drawing the eye the way a healthy one does. */
.ring { flex: 0 0 auto; }
.ring .track { fill: none; stroke: var(--line); stroke-width: 2; }
.ring .arc {
  fill: none;
  stroke-width: 2.5;
  stroke-linecap: round;
  transform: rotate(-90deg);
  transform-origin: 9px 9px;
}
.ring .arc.lapsed { stroke: var(--danger); }

/* Postures. Colour says WHICH agent; shape says WHAT it is doing. The two are
   kept separate so every state stays distinguishable in monochrome. */
.dot { flex: 0 0 auto; }
.posture-planning .mark { fill: none; stroke-dasharray: 2 2; }
.posture-coordinating .mark { animation: pulse 2.2s ease-in-out infinite; }
.posture-wrapping .mark { animation: fade 1.8s ease-in-out infinite alternate; }
.posture-idle { opacity: 0.4; }
.posture-gone .mark { fill: none; stroke-dasharray: 1 3; }
.posture-blocked .bar, .posture-gone .cross { stroke: var(--danger); stroke-width: 2; stroke-linecap: round; }

@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
@keyframes fade { from { opacity: 1; } to { opacity: 0.3; } }
@media (prefers-reduced-motion: reduce) {
  .posture-coordinating .mark, .posture-wrapping .mark { animation: none; }
  .posture-wrapping { opacity: 0.65; }
}

/* ------------------------------------------------------------------- lower */

#lower { display: grid; grid-template-columns: minmax(0, 1fr) 370px; min-height: 0; }
@media (max-width: 950px) {
  #lower { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; }
  #attention { border-left: 0; border-top: 1px solid var(--line); max-height: 45vh; }
}

/* ---------------------------------------------------------------- timeline */

#timeline-panel { display: grid; grid-template-rows: auto auto 1fr; min-height: 0; }

#scrubber { padding: 8px 16px; border-bottom: 1px solid var(--line); }
#scrubber .row { display: flex; align-items: center; gap: 12px; }
#scrubber .row.top { font-size: 11px; color: var(--ink-dim); margin-bottom: 4px; }
#scrub-state { font-weight: 700; }
#scrub-state.live { color: var(--ok); }
#scrub-state.past { color: var(--warn); }
#scrubber input[type="range"] { flex: 1; min-width: 0; accent-color: var(--ink-dim); }

#gaps {
  margin: 0 16px 8px;
  color: var(--warn);
  font-size: 11px;
  border-left: 3px solid var(--warn);
  padding: 2px 0 2px 8px;
}
#uninstrumented {
  margin: 0 16px 8px;
  color: var(--ink-faint);
  font-size: 11px;
  border-left: 3px solid var(--line);
  padding: 2px 0 2px 8px;
}

#log { overflow: auto; min-height: 0; padding: 4px 0 14px; }
#log .nothing { color: var(--ink-faint); padding: 10px 16px; }

.ev {
  display: grid;
  grid-template-columns: 52px 14px minmax(0, 1fr) auto;
  gap: 10px;
  align-items: baseline;
  padding: 2px 16px;
  border-left: 3px solid transparent;
}
.ev:hover { background: var(--panel); }
.ev.future { opacity: 0.3; }
.ev.at { background: var(--panel-2); border-left-color: var(--ink-dim); }
.ev .seq { color: var(--ink-faint); text-align: right; font-size: 11px; }
.ev .who { font-weight: 600; white-space: nowrap; }
.ev .what { color: var(--ink-dim); overflow-wrap: anywhere; }
.ev .gap-ms { color: var(--ink-faint); font-size: 11px; white-space: nowrap; }
.ev.blocked .what, .ev.conflict .what { color: var(--danger); }
.ev.override .what { color: var(--warn); }
.ev .swatch { width: 8px; height: 8px; border-radius: 50%; }

/* -------------------------------------------------------------- attention */

#attention {
  border-left: 1px solid var(--line);
  background: var(--panel);
  display: grid;
  grid-template-rows: auto 1fr auto;
  min-height: 0;
}
#attention h2 {
  margin: 0;
  padding: 9px 14px;
  font: 700 12px var(--mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  border-bottom: 1px solid var(--line);
  color: var(--ink-dim);
}
#attention h2 .n {
  display: inline-block;
  margin-left: 8px;
  padding: 0 7px;
  border-radius: 9px;
  background: var(--danger);
  color: #fff;
  font-weight: 700;
}
#attention h2 .n.zero { background: var(--line); color: var(--ink-faint); }

#queue { overflow: auto; padding: 12px 14px; min-height: 0; }
#queue .nothing { color: var(--ink-faint); }

.card {
  border: 1px solid var(--line);
  border-left: 3px solid var(--danger);
  border-radius: 4px;
  background: var(--panel-2);
  padding: 10px 12px;
  margin-bottom: 10px;
}
.card.warn { border-left-color: var(--warn); }
.card[aria-current="true"] { border-color: var(--ink-dim); box-shadow: 0 0 0 1px var(--ink-faint); }
.card .scope-key { font-weight: 700; overflow-wrap: anywhere; }
.card .rule { color: var(--ink-faint); font-size: 11px; }
.card .waiting { color: var(--warn); }
.card .side { margin-top: 8px; }
.card .side .who { font-weight: 600; }
.card .side .said { color: var(--ink-dim); }
.card .gone-note { margin-top: 8px; color: var(--danger); }

.actions { margin-top: 10px; display: flex; gap: 8px; align-items: center; }
button {
  font: 12px var(--mono);
  padding: 4px 10px;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--ink);
  cursor: pointer;
}
button:hover:not(:disabled) { border-color: var(--ink-faint); }
button.deny { border-color: var(--danger-dim); }
button:disabled { opacity: 0.4; cursor: not-allowed; }
input[type="text"] {
  flex: 1;
  min-width: 0;
  font: 12px var(--mono);
  padding: 4px 8px;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--ink);
}
.note { margin-top: 8px; color: var(--ink-faint); font-size: 11px; }
.outcome { margin-top: 8px; white-space: pre-wrap; color: var(--ink-dim); font-size: 11px; }
pre {
  margin: 6px 0 0;
  padding: 7px 9px;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 4px;
  overflow-x: auto;
  font-size: 11px;
}

#hint { padding: 8px 14px; border-top: 1px solid var(--line); color: var(--ink-faint); font-size: 11px; }
kbd {
  border: 1px solid var(--line);
  border-bottom-width: 2px;
  border-radius: 3px;
  padding: 0 4px;
  background: var(--panel-2);
}

/* ------------------------------------------------------------ empty state */

#empty { padding: 22px 16px; max-width: 760px; }
#empty h1 { font: 700 15px var(--mono); margin: 0 0 10px; }
#empty p { color: var(--ink-dim); margin: 0 0 12px; }
#empty ol { color: var(--ink-dim); padding-left: 20px; margin: 0 0 14px; }
#empty li { margin-bottom: 12px; }
#empty li > .title { color: var(--ink); font-weight: 600; }
`;

/**
 * The document.
 *
 * Every panel exists in the markup from the start and is shown or hidden by
 * `page.ts`, rather than being created on demand. That keeps the structure
 * readable in "view source", which for a tool like this is a feature: a
 * person debugging why their agent is not showing up should be able to read
 * the page.
 */
export function renderPage(opts: PageOptions): string {
  const base = opts.base ?? '';
  const config = embedJson({
    source: opts.source,
    canArbitrate: opts.canArbitrate,
    arbitrateNote: opts.arbitrateNote,
    base,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>avise dash</title>
<style>${STYLE}</style>
</head>
<body>

<header>
  <span class="brand">avise dash</span>
  <span class="source">${escapeHtml(opts.source)}</span>
  <span class="counts">
    <span><b id="c-agents">0</b> agents</span>
    <span><b id="c-claims">0</b> claims</span>
    <span class="alarm"><b id="c-attention">0</b> need attention</span>
    <span class="stale" id="stale" hidden>not live</span>
  </span>
</header>

<div id="error" hidden></div>

<div id="fleet"></div>

<div id="lower">
  <div id="timeline-panel">
    <div id="empty" hidden></div>

    <div id="scrubber">
      <div class="row top">
        <span id="scrub-state" class="live">LIVE</span>
        <span id="scrub-at"></span>
      </div>
      <div class="row">
        <input type="range" id="scrub" min="0" max="0" value="0" step="1"
               aria-label="scrub the event log backwards">
        <button id="to-live" type="button" hidden>back to live</button>
      </div>
    </div>

    <div>
      <div id="gaps" hidden></div>
      <div id="uninstrumented" hidden></div>
    </div>

    <div id="log" aria-live="off"></div>
  </div>

  <aside id="attention">
    <h2>Needs attention <span class="n zero" id="q-count">0</span></h2>
    <div id="queue"></div>
    <div id="hint">
      <kbd>&uarr;</kbd><kbd>&darr;</kbd> cycle the queue &middot;
      <kbd>&larr;</kbd><kbd>&rarr;</kbd> scrub &middot;
      <kbd>esc</kbd> live &middot; read-only except arbitration
    </div>
  </aside>
</div>

<script type="application/json" id="dash-config">${config}</script>
<script type="module" src="${base}/dash/page.js"></script>
</body>
</html>
`;
}

/**
 * The empty-ledger panel, as data.
 *
 * Here rather than in `page.ts` because it is prose, and because it is
 * asserted on in a test: a first run hits this screen every single time, so it
 * is the most-read thing the dash has, and it has to say what to type. A blank
 * screen that happens to be correct is still a failure.
 */
export const EMPTY_STATE = {
  heading: 'This ledger is empty. No agent has declared anything yet.',
  blurb:
    'The dash draws what the coordination log contains, and the log is written by ' +
    'agents calling the avise MCP tools. Nothing here is wrong — there is simply ' +
    'nothing to draw yet. This page polls, so it will fill in on its own; nothing ' +
    'needs reloading.',
  steps: [
    {
      title: 'Wire the MCP server into your agents',
      body: 'avise init',
      after:
        'This detects the agents on this machine, writes their MCP config and leaves ' +
        'an AVISE.md telling them the protocol. Restart the agent afterwards.',
    },
    {
      title: 'Have an agent register, then declare',
      body:
        'register_agent({ name: "implementer" })\n' +
        'declare_intent({\n' +
        '  agent_id: "<the id register_agent returned>",\n' +
        '  summary: "add idempotency keys to the charge path",\n' +
        '  scopes: ["file:src/pay.ts=MODIFY"]\n' +
        '})',
      after:
        'The first declaration is what puts an agent on this page. It appears as ' +
        'planning, and moves to working once it calls claim_scope.',
    },
    {
      title: 'Or point the dash at a ledger that is not empty',
      body: 'avise dash --db /path/to/.avise/ledger.db',
      after:
        'Two agents only see each other through one ledger. In separate git worktrees ' +
        'each has its own repo root, so each needs the same --db. Across machines they ' +
        'share a relay: avise dash --relay <url> --token <tok>.',
    },
  ],
} as const;
