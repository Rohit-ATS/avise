/**
 * The browser entry: what draws the page.
 *
 * Ordinary type-checked TypeScript rather than a string inside `view.ts`, and
 * served as `dist/page.js` for the same reason `activity.js` is: a few hundred
 * lines of DOM code embedded in a template literal is a few hundred lines
 * nothing checks.
 *
 * It owns no model. Every derived fact on the page comes from `activity.ts`,
 * `visual.ts` and `attention.ts` — the same modules the tests run — and this
 * file only decides where things go and what they look like. If you find
 * yourself about to compute a state here, it belongs in `activity.ts`, where
 * there is a table test waiting for it.
 *
 * The one piece of real logic here is the clock, and it is worth reading.
 * `deriveActivity` takes `now` as a parameter and never reads one, so this
 * file has to supply it — and must not simply use the browser's. The ledger's
 * clock belongs to whoever holds the ledger (see `LedgerBackend.now`), and
 * against a relay that is another machine. So `now` is the server's instant
 * plus however long ago we received it: lease rings tick smoothly between
 * polls without this tab's possibly-skewed clock ever deciding whether a lease
 * has lapsed.
 */
import {
  ACTIVITY_MEANING,
  deriveFleet,
  type ActivityState,
  type AgentActivity,
  type DashEvent,
  type DerivedClaim,
  type FleetSnapshot,
} from './activity.js';
import { agentColor, leaseFraction, scopeDir, scopeLeaf } from './visual.js';
import { brief, buildAttention, type AttentionItem } from './attention.js';

// ------------------------------------------------------------------ the wire

interface TimelineEntry {
  readonly seq: number;
  readonly at: number;
  readonly actor: string;
  readonly actorName: string;
  readonly headline: string;
  readonly type: string;
  readonly sinceMs: number | null;
}

interface Gap {
  readonly kind: string;
  readonly atSeq: number;
  readonly what: string;
}

interface Poll {
  readonly now: number;
  readonly seq: number;
  readonly events: readonly DashEvent[];
  readonly entries: readonly TimelineEntry[];
  readonly gaps: readonly Gap[];
  readonly writesInstrumented: boolean;
}

interface Config {
  readonly source: string;
  readonly canArbitrate: boolean;
  readonly arbitrateNote: string;
  readonly base: string;
}

const POLL_MS = 2_000;
/** Redraw between polls, so lease rings move rather than jump. */
const TICK_MS = 1_000;

const config: Config = JSON.parse(
  document.getElementById('dash-config')?.textContent ?? '{}',
) as Config;

// ------------------------------------------------------------------- state

const events: DashEvent[] = [];
const entries: TimelineEntry[] = [];
let gaps: readonly Gap[] = [];
let writesInstrumented = true;
let cursor = 0;
/** The server's instant at the last successful poll, and when we got it. */
let serverNow = 0;
let receivedAt = 0;
let polling = true;

/** null means live; a sequence means the log is being read at that point. */
let scrubSeq: number | null = null;
let queueIndex = 0;
/** Keyed by conflict id, so an outcome survives a redraw. */
const outcomes = new Map<string, string>();

// -------------------------------------------------------------- DOM helpers

const SVG_NS = 'http://www.w3.org/2000/svg';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function s(tag: string, attrs: Record<string, string | number> = {}): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function need<T extends Element>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`avise dash: the page is missing #${id}`);
  return node as unknown as T;
}

// ----------------------------------------------------------------- polling

/**
 * One poll. Delta by `seq`, which every event already carries — which is why
 * this needs no websocket and no server-side session: the cursor is the whole
 * protocol state, it lives in this tab, and a reload starts from zero and
 * catches up.
 */
async function poll(): Promise<void> {
  try {
    const res = await fetch(`${config.base}/v1/events?since=${cursor}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`the dash server answered ${res.status}`);
    const data = (await res.json()) as Poll;

    for (const ev of data.events) events.push(ev);
    for (const entry of data.entries) entries.push(entry);
    gaps = data.gaps;
    writesInstrumented = data.writesInstrumented;
    cursor = Math.max(cursor, data.seq);
    serverNow = data.now;
    receivedAt = Date.now();
    showError(null);
  } catch (err) {
    // A failed poll must never blank the page. What is drawn is still true,
    // it is just no longer current, and saying so is better than either
    // pretending or clearing the screen.
    showError(`${(err as Error).message}. Showing the last good read — this is no longer live.`);
  }
  render();
}

function showError(message: string | null): void {
  const box = need<HTMLDivElement>('error');
  const stale = need<HTMLElement>('stale');
  box.hidden = message === null;
  stale.hidden = message === null;
  if (message !== null) box.textContent = message;
}

/** The instant to judge against. See the note at the top of the file. */
function effectiveNow(): number {
  const at = scrubSeq;
  if (at !== null) {
    const when = events.find((e) => e.seq === at)?.at;
    if (when !== undefined) return when;
  }
  if (serverNow === 0) return Date.now();
  return serverNow + (Date.now() - receivedAt);
}

function visibleEvents(): readonly DashEvent[] {
  const at = scrubSeq;
  return at === null ? events : events.filter((e) => e.seq <= at);
}

// -------------------------------------------------------------------- render

function render(): void {
  const now = effectiveNow();
  const fleet = deriveFleet(visibleEvents(), { now });

  const isEmpty = events.length === 0;
  need<HTMLDivElement>('empty').hidden = !isEmpty;
  need<HTMLDivElement>('scrubber').hidden = isEmpty;
  if (isEmpty) renderEmpty();

  const queue = buildAttention({
    now,
    agents: fleet.agents,
    conflicts: fleet.conflicts,
    intents: fleet.intents,
  });

  need<HTMLElement>('c-agents').textContent = String(fleet.agents.length);
  need<HTMLElement>('c-claims').textContent = String(fleet.claims.length);
  need<HTMLElement>('c-attention').textContent = String(queue.length);

  renderFleet(fleet, now, queue);
  renderQueue(queue);
  renderTimeline(now);
}

// ---------------------------------------------------------------- empty state

function renderEmpty(): void {
  const box = need<HTMLDivElement>('empty');
  if (box.childElementCount > 0) return;

  box.appendChild(el('h1', {}, 'This ledger is empty. No agent has declared anything yet.'));
  box.appendChild(
    el(
      'p',
      {},
      'The dash draws what the coordination log contains, and the log is written by ' +
        'agents calling the avise MCP tools. Nothing here is wrong — there is simply ' +
        'nothing to draw yet. This page polls, so it will fill in on its own; nothing ' +
        'needs reloading.',
    ),
  );

  const steps: Array<[string, string, string]> = [
    [
      'Wire the MCP server into your agents',
      'avise init',
      'This detects the agents on this machine, writes their MCP config and leaves an ' +
        'AVISE.md telling them the protocol. Restart the agent afterwards.',
    ],
    [
      'Have an agent register, then declare',
      'register_agent({ name: "implementer" })\n' +
        'declare_intent({\n' +
        '  agent_id: "<the id register_agent returned>",\n' +
        '  summary: "add idempotency keys to the charge path",\n' +
        '  scopes: ["file:src/pay.ts=MODIFY"]\n' +
        '})',
      'The first declaration is what puts an agent on this page. It appears as ' +
        'planning, and moves to working once it calls claim_scope.',
    ],
    [
      'Or point the dash at a ledger that is not empty',
      'avise dash --db /path/to/.avise/ledger.db',
      'Two agents only see each other through one ledger. In separate git worktrees ' +
        'each has its own repo root, so each needs the same --db. Across machines they ' +
        'share a relay: avise dash --relay <url> --token <tok>.',
    ],
  ];

  const list = el('ol');
  for (const [title, body, after] of steps) {
    const li = el('li');
    li.appendChild(el('div', { class: 'title' }, title));
    li.appendChild(el('pre', {}, body));
    li.appendChild(el('div', {}, after));
    list.appendChild(li);
  }
  box.appendChild(list);
}

// -------------------------------------------------------------------- fleet

/**
 * The fleet strip: one card per registered agent.
 *
 * Every agent appears, holding something or not. That is deliberate — a
 * blocked agent holds nothing by definition, and it is the one most likely to
 * need a person, so a layout that only drew holders would hide exactly the
 * thing worth seeing.
 */
function renderFleet(
  fleet: FleetSnapshot,
  now: number,
  queue: readonly AttentionItem[],
): void {
  const box = need<HTMLDivElement>('fleet');
  box.textContent = '';

  if (fleet.agents.length === 0) {
    box.appendChild(
      el(
        'span',
        { class: 'none' },
        events.length === 0
          ? 'No agents yet.'
          : 'No agent has registered at this point in the log.',
      ),
    );
    return;
  }

  const contested = new Set(queue.map((q) => q.normKey));
  const byAgent = new Map<string, DerivedClaim[]>();
  for (const claim of fleet.claims) {
    const list = byAgent.get(claim.agentId) ?? [];
    list.push(claim);
    byAgent.set(claim.agentId, list);
  }

  for (const agent of fleet.agents) {
    box.appendChild(
      agentCard(agent, byAgent.get(agent.agentId) ?? [], contested, now),
    );
  }
}

const BAD_STATES = new Set<ActivityState>(['blocked', 'gone']);

function agentCard(
  agent: AgentActivity,
  claims: readonly DerivedClaim[],
  contested: ReadonlySet<string>,
  now: number,
): HTMLElement {
  const bad = BAD_STATES.has(agent.state);
  const card = el('div', { class: `agent${bad ? ' needs' : ''}` });

  const top = el('div', { class: 'top' });
  top.appendChild(posture(agent.state, agent.agentId, 16));
  top.appendChild(el('span', { class: 'name', title: agent.agentId }, agent.name));
  top.appendChild(
    el(
      'span',
      { class: `state${bad ? ' bad' : ''}`, title: ACTIVITY_MEANING[agent.state] },
      agent.state,
    ),
  );
  top.appendChild(el('span', { class: 'since' }, `${brief(now - agent.since)}`));
  card.appendChild(top);

  if (claims.length === 0) {
    card.appendChild(
      el(
        'div',
        { class: 'nothing' },
        agent.state === 'blocked'
          ? 'holds nothing — its declaration was refused'
          : 'holds nothing',
      ),
    );
    return card;
  }

  const scopes = el('div', { class: 'scopes' });
  for (const claim of [...claims].sort((a, b) => a.normKey.localeCompare(b.normKey))) {
    scopes.appendChild(scopeRow(claim, contested.has(claim.normKey), now));
  }
  card.appendChild(scopes);
  return card;
}

/**
 * One held scope: lease ring, key, and what is left.
 *
 * Overlay priority 1 is the conflict mark and priority 2 is the ring, and
 * they are drawn at the exact scope rather than on the agent, because
 * "somewhere in packages/core" is not something anyone can act on.
 */
function scopeRow(claim: DerivedClaim, conflicted: boolean, now: number): HTMLElement {
  const row = el('div', { class: `scope${conflicted ? ' contested' : ''}` });
  row.appendChild(leaseRing(claim, now));

  const key = el('span', { class: 'key', title: claim.normKey });
  const dir = scopeDir(claim.normKey);
  if (dir !== '') key.appendChild(el('span', { class: 'dir' }, dir));
  key.appendChild(el('span', { class: 'leaf' }, scopeLeaf(claim.normKey)));
  row.appendChild(key);

  if (conflicted) row.appendChild(el('span', { class: 'flag' }, 'CONFLICT'));

  const lapsed = claim.expiresAt !== null && claim.expiresAt <= now;
  row.appendChild(
    el(
      'span',
      { class: `left${lapsed ? ' lapsed' : ''}` },
      claim.expiresAt === null
        ? 'lease not recorded'
        : lapsed
          ? `lapsed ${brief(now - claim.expiresAt)} ago`
          : `${brief(claim.expiresAt - now)} left`,
    ),
  );
  return row;
}

const RING_R = 7;
const RING_C = 2 * Math.PI * RING_R;

function leaseRing(claim: DerivedClaim, now: number): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ring');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('aria-hidden', 'true');
  svg.appendChild(s('circle', { class: 'track', cx: 9, cy: 9, r: RING_R }));

  const left = leaseFraction(claim, now);
  if (left === null) return svg;
  const lapsed = left <= 0;
  const arc = s('circle', {
    class: `arc${lapsed ? ' lapsed' : ''}`,
    cx: 9,
    cy: 9,
    r: RING_R,
    'stroke-dasharray': `${(RING_C * Math.max(left, 0.02)).toFixed(2)} ${RING_C.toFixed(2)}`,
    opacity: lapsed ? '1' : (0.35 + 0.65 * left).toFixed(2),
  });
  if (!lapsed) arc.setAttribute('stroke', agentColor(claim.agentId));
  svg.appendChild(arc);
  return svg;
}

/**
 * An agent, drawn by posture.
 *
 * Colour says WHICH agent; shape says WHAT it is doing. The two are kept
 * strictly separate so that every state remains distinguishable in
 * monochrome — a view whose only channel is hue is a view that misleads
 * anyone who cannot tell two of them apart.
 */
function posture(state: ActivityState, agentId: string, size: number): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `dot posture-${state}`);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${state}: ${ACTIVITY_MEANING[state]}`);

  const c = size / 2;
  const colour = agentColor(agentId);
  const mark = s('circle', {
    class: 'mark',
    cx: c,
    cy: c,
    r: size * 0.3,
    fill: colour,
    stroke: colour,
    'stroke-width': 1.6,
  });
  svg.appendChild(mark);

  if (state === 'blocked') {
    svg.appendChild(s('line', { class: 'bar', x1: 1, y1: c, x2: size - 1, y2: c }));
  }
  if (state === 'gone') {
    svg.appendChild(s('line', { class: 'cross', x1: 2, y1: 2, x2: size - 2, y2: size - 2 }));
    svg.appendChild(s('line', { class: 'cross', x1: size - 2, y1: 2, x2: 2, y2: size - 2 }));
  }
  return svg;
}

// ---------------------------------------------------------------- attention

/**
 * The Needs Attention queue.
 *
 * Overlay priority 3, and the reason this view is worth building: a blocked
 * collision genuinely needs a human decision, and this is the honest answer
 * to "who resolves it?".
 */
function renderQueue(queue: readonly AttentionItem[]): void {
  const box = need<HTMLDivElement>('queue');
  const count = need<HTMLElement>('q-count');
  count.textContent = String(queue.length);
  count.className = queue.length === 0 ? 'n zero' : 'n';
  box.textContent = '';

  if (queue.length === 0) {
    box.appendChild(
      el(
        'p',
        { class: 'nothing' },
        events.length === 0
          ? 'Nothing yet — the ledger is empty.'
          : 'Nothing is waiting on a person. Every collision the referee recorded has ' +
            'been ruled on, or has cleared on its own.',
      ),
    );
    return;
  }

  queueIndex = Math.min(Math.max(queueIndex, 0), queue.length - 1);
  for (const [i, item] of queue.entries()) box.appendChild(card(item, i === queueIndex));
  box.children[queueIndex]?.scrollIntoView({ block: 'nearest' });
}

function card(item: AttentionItem, current: boolean): HTMLElement {
  const node = el('div', {
    class: `card${item.verdict === 'warn' ? ' warn' : ''}`,
    'aria-current': current ? 'true' : 'false',
  });

  node.appendChild(el('div', { class: 'scope-key' }, item.normKey));
  node.appendChild(
    el(
      'div',
      { class: 'rule' },
      `${item.verdict.toUpperCase()} · ${item.rule} · ${item.conflictId}`,
    ),
  );
  node.appendChild(
    el('div', { class: 'waiting' }, `waiting ${brief(item.waitingMs)} for a decision`),
  );

  const refused = el('div', { class: 'side' });
  refused.appendChild(el('span', { class: 'who' }, `${item.incomingAgent} was refused`));
  refused.appendChild(el('div', { class: 'said' }, `“${item.incomingSummary}”`));
  node.appendChild(refused);

  if (item.holderAgent !== null) {
    const holder = el('div', { class: 'side' });
    holder.appendChild(el('span', { class: 'who' }, `${item.holderAgent} holds it`));
    if (item.holderSummary !== null) {
      holder.appendChild(el('div', { class: 'said' }, `“${item.holderSummary}”`));
    }
    node.appendChild(holder);
  }

  if (item.holderIsGone) {
    // The usual resolution for a blocked collision is "wait for the holder to
    // finish". That advice is wrong when the holder is not coming back, and a
    // person who can see this resolves it differently.
    node.appendChild(
      el(
        'div',
        { class: 'gone-note' },
        'The holder is gone: its lease lapsed and was never released. Waiting will not clear this.',
      ),
    );
  }

  const outcome = outcomes.get(item.conflictId);
  if (outcome !== undefined) node.appendChild(el('div', { class: 'outcome' }, outcome));

  if (!config.canArbitrate) {
    node.appendChild(el('div', { class: 'note' }, config.arbitrateNote));
    node.appendChild(
      el('pre', {}, `avise arbitrate ${item.conflictId} --allow | --deny --note "<why>"`),
    );
    return node;
  }

  const actions = el('div', { class: 'actions' });
  const note = el('input', { type: 'text', placeholder: 'why (optional)' });
  const allow = el('button', { type: 'button' }, 'Allow');
  const deny = el('button', { type: 'button', class: 'deny' }, 'Deny');
  const buttons = [allow, deny];
  allow.addEventListener('click', () => void arbitrate(item.conflictId, 'allow', note.value, buttons));
  deny.addEventListener('click', () => void arbitrate(item.conflictId, 'deny', note.value, buttons));
  actions.appendChild(allow);
  actions.appendChild(deny);
  actions.appendChild(note);
  node.appendChild(actions);

  // Said at the point of the decision, not only in the docs. A person who
  // clicks Allow and expects the scope to change hands has been misled by a
  // button.
  node.appendChild(
    el(
      'div',
      { class: 'note' },
      'Records your ruling. It does NOT move the lease — avise never takes one from a running agent.',
    ),
  );
  return node;
}

/**
 * The one write this page can make.
 *
 * It goes to the dash server, which calls the same `arbitrate` the CLI calls.
 * There is no second path into the ledger: no SQL, no ledger handle, and
 * nothing this can do that a terminal cannot.
 */
async function arbitrate(
  conflictId: string,
  decision: 'allow' | 'deny',
  note: string,
  buttons: readonly HTMLButtonElement[],
): Promise<void> {
  for (const b of buttons) b.disabled = true;
  try {
    const res = await fetch(`${config.base}/v1/arbitrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conflictId, decision, note }),
    });
    const data = (await res.json()) as { ok: boolean; text: string };
    outcomes.set(conflictId, data.text);
  } catch (err) {
    outcomes.set(conflictId, `The ruling was NOT recorded: ${(err as Error).message}`);
  }
  await poll();
}

// ------------------------------------------------------------------ timeline

/**
 * Overlay priority 4: the append-only log, scrubbable backwards.
 *
 * This is the main panel, and it was not designed to be. Rooms were, and they
 * lost the scale test in `fixtures.ts` — the timeline is legible with one
 * event in it, which an office full of agents is not. The README has the
 * numbers.
 *
 * The headlines come from `core`'s replay reducer, computed server-side and
 * sent with the poll: there is one replay implementation in this tree and this
 * is not it. What happens here is the scrub, and the scrub is free — every
 * derived fact on the page is a pure function of the events and an instant, so
 * showing the fleet as it stood at sequence n is the same call with a shorter
 * list and an earlier `now`.
 */
function renderTimeline(now: number): void {
  const scrub = need<HTMLInputElement>('scrub');
  const stateLabel = need<HTMLElement>('scrub-state');
  const atLabel = need<HTMLElement>('scrub-at');
  const toLive = need<HTMLButtonElement>('to-live');

  const first = events[0]?.seq ?? 0;
  const last = events[events.length - 1]?.seq ?? 0;
  scrub.min = String(first);
  scrub.max = String(last);
  if (scrubSeq === null) scrub.value = String(last);

  const live = scrubSeq === null;
  stateLabel.textContent = live ? 'LIVE' : `AT #${scrubSeq}`;
  stateLabel.className = live ? 'live' : 'past';
  toLive.hidden = live;
  atLabel.textContent = live
    ? `${events.length} event${events.length === 1 ? '' : 's'}`
    : `${new Date(now).toISOString().replace('T', ' ').slice(0, 19)}Z · ` +
      `${brief(Date.now() - now)} earlier · ${events.length - visibleEvents().length} hidden`;

  renderLog(scrubSeq ?? last);
  renderFindings();
}

const EVENT_TONE: Readonly<Record<string, string>> = {
  'conflict.detected': 'conflict',
  'claim.denied': 'conflict',
  'write.blocked': 'blocked',
  'write.override': 'override',
};

function renderLog(atSeq: number): void {
  const box = need<HTMLDivElement>('log');
  box.textContent = '';

  if (entries.length === 0) {
    box.appendChild(
      el('p', { class: 'nothing' }, 'Nothing recorded yet. The log fills as agents call the tools.'),
    );
    return;
  }

  // Newest first: the thing that just happened is the thing being looked for.
  let atRow: HTMLElement | null = null;
  for (const entry of [...entries].reverse()) {
    const tone = EVENT_TONE[entry.type] ?? '';
    const future = entry.seq > atSeq;
    const row = el('div', {
      class: `ev${tone === '' ? '' : ` ${tone}`}${future ? ' future' : ''}${entry.seq === atSeq ? ' at' : ''}`,
    });
    row.appendChild(el('span', { class: 'seq' }, `#${entry.seq}`));

    const swatch = el('span', { class: 'swatch' });
    swatch.style.background =
      entry.actor === 'human' || entry.actor === 'system'
        ? 'var(--ink-faint)'
        : agentColor(entry.actor);
    row.appendChild(swatch);

    const what = el('span', { class: 'what' });
    what.appendChild(el('span', { class: 'who' }, `${entry.actorName} `));
    what.appendChild(el('span', {}, entry.headline));
    row.appendChild(what);

    row.appendChild(
      el('span', { class: 'gap-ms' }, entry.sinceMs === null ? '' : `+${brief(entry.sinceMs)}`),
    );

    // Clicking an event scrubs to it. The slider is for sweeping; this is for
    // "show me the fleet at the moment that happened", which is the question
    // a reader actually has when they spot a conflict in the log.
    row.addEventListener('click', () => {
      const last = events[events.length - 1]?.seq ?? 0;
      scrubSeq = entry.seq >= last ? null : entry.seq;
      render();
    });

    if (entry.seq === atSeq) atRow = row;
    box.appendChild(row);
  }
  atRow?.scrollIntoView({ block: 'nearest' });
}

/**
 * The integrity findings, from the same replay reducer.
 *
 * A timeline with holes in it that does not say so is worse than no timeline:
 * presenting a fragment as the whole story is the failure the audit path
 * exists to avoid, and a prettier view must not quietly reintroduce it.
 */
function renderFindings(): void {
  const gapBox = need<HTMLDivElement>('gaps');
  if (gaps.length === 0) {
    gapBox.hidden = true;
  } else {
    gapBox.hidden = false;
    gapBox.textContent =
      `${gaps.length} integrity finding${gaps.length === 1 ? '' : 's'} — this log has holes: ` +
      gaps.map((g) => `${g.what} (at #${g.atSeq})`).join(' · ');
  }

  const note = need<HTMLDivElement>('uninstrumented');
  const show = events.length > 0 && !writesInstrumented;
  note.hidden = !show;
  if (show) {
    note.textContent =
      'This log holds no write observations, so the guard hooks were never installed here. ' +
      'An empty enforcement record is not a clean one: nothing on this page can tell you ' +
      'whether an agent wrote outside its claim. Run `avise init --strict`.';
  }
}

// ------------------------------------------------------------------ controls

function wire(): void {
  const scrub = need<HTMLInputElement>('scrub');
  scrub.addEventListener('input', () => {
    const value = Number(scrub.value);
    const last = events[events.length - 1]?.seq ?? 0;
    scrubSeq = value >= last ? null : value;
    render();
  });

  need<HTMLButtonElement>('to-live').addEventListener('click', () => {
    scrubSeq = null;
    render();
  });

  // Up and down cycle the queue; left and right scrub. Both are arrow keys,
  // and the hint in the page says which is which, because a control nobody
  // can find is not a control.
  document.addEventListener('keydown', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

    if (ev.key === 'ArrowDown') {
      queueIndex += 1;
    } else if (ev.key === 'ArrowUp') {
      queueIndex = Math.max(0, queueIndex - 1);
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      const last = events[events.length - 1]?.seq ?? 0;
      const first = events[0]?.seq ?? 0;
      const next = (scrubSeq ?? last) + (ev.key === 'ArrowRight' ? 1 : -1);
      scrubSeq = next >= last ? null : Math.max(first, next);
    } else if (ev.key === 'Escape') {
      scrubSeq = null;
    } else {
      return;
    }
    ev.preventDefault();
    render();
  });

  // Stop polling while the tab is hidden. A dash left open in a background tab
  // overnight should not keep a ledger's file handle busy for nothing.
  document.addEventListener('visibilitychange', () => {
    polling = document.visibilityState === 'visible';
    if (polling) void poll();
  });
}

wire();
void poll();
window.setInterval(() => {
  if (polling) void poll();
}, POLL_MS);
// Between polls, redraw so the lease rings move rather than jump every two
// seconds. This reads no new data: it only advances `now`.
window.setInterval(() => {
  if (polling && scrubSeq === null && events.length > 0) render();
}, TICK_MS);
