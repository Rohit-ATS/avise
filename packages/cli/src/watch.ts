/**
 * `avise watch`: the ledger as a live screen.
 *
 * `avise status` answers "what is true right now" and exits. That is the
 * right shape for a script and the wrong shape for a human supervising
 * several agents, who needs to notice a block within seconds of it happening
 * rather than whenever they next think to re-run a command. Polling a
 * command by hand is also how people end up watching the wrong thing: the
 * interesting moment is short, and `status` only shows you the moment you
 * asked.
 *
 * The rendering is split in two on purpose:
 *
 *  - `frame()` is pure. Facts and a clock in, lines out. It is the whole
 *    layout, and it is testable without a terminal, a timer or a database.
 *  - `runWatch()` owns the clock, the keyboard and the ledger. It is the only
 *    part that cannot be tested by calling it, and it is deliberately thin.
 *
 * Two clocks, not one: data is re-read a few times a second, animation
 * advances every frame. Re-reading SQLite at 20fps would be wasteful and
 * animating at the data rate would stutter.
 */

import { formatDuration } from '@avise/core';
import type { Ledger, LedgerStatus, EventRow } from '@avise/ledger';

import { bar, breathe, ellipsis, spinner, sweep } from './ui/anim.js';
import {
  deriveMood,
  driftAt,
  faceAt,
  hashId,
  moodColor,
  moodLabel,
  speciesFor,
  speech,
  type Mood,
} from './ui/pets.js';
import { Screen, canRunLive, type Key } from './ui/screen.js';
import { displayWidth, pad, wrap } from './ui/style.js';
import { resolveTheme, themeNames, type Theme } from './ui/theme.js';
import { Ui } from './ui/components.js';
import { stdoutCapabilities } from './ui/capabilities.js';

/** Everything the view draws, gathered in one read so the frame is coherent. */
export interface WatchSnapshot {
  readonly status: LedgerStatus;
  readonly events: readonly EventRow[];
  /** Per-agent timestamp of the last `intent.done`, for the "done" mood. */
  readonly lastDoneAt: ReadonlyMap<string, number>;
}

export interface WatchViewState {
  /** Index into the open-conflict list, or -1 for nothing selected. */
  readonly selected: number;
  readonly showPets: boolean;
  readonly showHelp: boolean;
  readonly showMission: boolean;
  /** A transient line shown in the footer after an action. */
  readonly flash: string | null;
  readonly flashLevel: 'ok' | 'warn' | 'error';
  /** Monotonic ms since the view opened. Drives every animation. */
  readonly elapsed: number;
  /** Wall-clock now, for durations. */
  readonly now: number;
}

/** A pet with its derived mood, ready to draw. */
interface Resolved {
  readonly agentId: string;
  readonly name: string;
  readonly mood: Mood;
  readonly seed: number;
  readonly heldScopes: number;
  readonly openIntents: number;
  readonly lastSeenAt: number;
}

/**
 * Work out each agent's mood from the snapshot.
 *
 * Exported because the mapping from ledger rows to moods is the part of the
 * pets with real behaviour in it, and a pet that reads "working" while its
 * agent is blocked would make the whole strip worth ignoring.
 */
export function resolvePets(snap: WatchSnapshot): Resolved[] {
  const { status, lastDoneAt } = snap;
  const now = status.now;

  // Which agents are on the wrong end of an open block.
  const blockedBy = new Map<string, number>();
  for (const c of status.openConflicts) {
    if (c.verdict !== 'block') continue;
    blockedBy.set(c.incomingAgentId, (blockedBy.get(c.incomingAgentId) ?? 0) + 1);
  }

  // The soonest lease expiry per agent.
  const nearest = new Map<string, number>();
  for (const h of status.heldScopes) {
    const prev = nearest.get(h.agentId);
    if (prev === undefined || h.expiresAt < prev) nearest.set(h.agentId, h.expiresAt);
  }

  return status.agents.map((a) => {
    const expiry = nearest.get(a.id);
    const done = lastDoneAt.get(a.id);
    const mood = deriveMood({
      blockedConflicts: blockedBy.get(a.id) ?? 0,
      heldScopes: a.heldScopes,
      openIntents: a.openIntents,
      msToNearestExpiry: expiry === undefined ? null : expiry - now,
      msSinceLastSeen: now - a.lastSeenAt,
      msSinceRegistered: now - a.registeredAt,
      msSinceLastDone: done === undefined ? null : now - done,
    });
    return {
      agentId: a.id,
      name: a.name,
      mood,
      seed: hashId(a.id) % 1000,
      heldScopes: a.heldScopes,
      openIntents: a.openIntents,
      lastSeenAt: a.lastSeenAt,
    };
  });
}

/**
 * The paddock: three rows of drifting pets.
 *
 * Pets are placed by their drift position and then nudged apart, rather than
 * laid out in a grid, so the strip reads as creatures in a space instead of
 * a row of icons. Collision handling is a single left-to-right pass: good
 * enough to stop overlap, cheap enough to run every frame.
 */
function paddock(u: Ui, pets: readonly Resolved[], state: WatchViewState): string[] {
  const width = u.width;
  if (pets.length === 0) {
    const pulse = breathe(state.elapsed, 2600);
    const dim = pulse > 0.5 ? (t: string) => u.muted(t) : (t: string) => u.border(t);
    return [
      '',
      `  ${dim('no agents yet')}  ${u.muted(
        `${spinner('dots', state.elapsed, u.caps)} waiting for one to register${ellipsis(state.elapsed)}`,
      )}`,
      '',
    ];
  }

  // Fit the cast to the strip rather than letting it overflow. A pet pushed
  // past the right edge used to be dropped from the render silently, which
  // is the one thing the paddock must never do: a missing pet reads as an
  // agent that is not there. Names shrink first, then the overflow is stated
  // as a count.
  const FACE = 5;
  const roomy = Math.max(...pets.map((p) => displayWidth(p.name) + 2), FACE + 2);
  const fair = Math.floor((width - 2) / pets.length);
  const cellWidth = Math.max(FACE + 1, Math.min(roomy, fair));
  const fits = Math.max(1, Math.floor((width - 2) / cellWidth));
  // When there is an overflow count to draw, it needs columns of its own --
  // otherwise it lands past the right edge and is skipped, which is exactly
  // the silent drop the count exists to prevent.
  const capacity =
    pets.length > fits ? Math.max(1, Math.floor((width - 7) / cellWidth)) : fits;
  const over = Math.max(0, pets.length - capacity);
  const cast = over > 0 ? pets.slice(0, capacity) : pets;
  // The marker's columns are taken out of the drift span too. Left in, the
  // last pet drifts over them, the render skips the overlapped token, and
  // the count that was supposed to report the overflow disappears.
  const reserved = over > 0 ? 5 : 0;
  const span = Math.max(0, width - 2 - cellWidth * cast.length - reserved);

  // Each pet owns a lane and drifts only inside it. Three passes used to do
  // this job -- lanes, then a push-apart, then an edge clamp -- and they
  // fought: differing drift let a pet cross into its neighbour's lane, the
  // push-apart cascaded the whole cast rightwards, and the clamp pulled two
  // of them onto the same column, where the renderer silently dropped one.
  // Bounding the drift by the lane's own slack makes a collision impossible
  // to express, so there is nothing left to resolve.
  const slack = Math.max(0, cellWidth - FACE);
  const placed = cast.map((p, i) => ({
    pet: p,
    lane: 2 + i * cellWidth,
    x: 2 + i * cellWidth + driftAt(p.mood, state.elapsed, p.seed, slack),
  }));
  const rows: Array<Array<{ x: number; text: string }>> = [[], [], []];
  for (const { pet, x, lane } of placed) {
    const color = moodColor(pet.mood, u.theme);
    const face = faceAt(speciesFor(pet.agentId), pet.mood, state.elapsed, pet.seed);
    const said = speech(pet.mood);

    if (said !== null) {
      const bubble = pet.mood === 'blocked' || pet.mood === 'urgent' ? u.bold(said) : said;
      rows[0]!.push({ x, text: u.paint.fg(bubble, color) });
    }
    rows[1]!.push({ x, text: u.paint.fg(face, color, { bold: pet.mood === 'blocked' }) });
    rows[2]!.push({ x: lane, text: u.muted(u.cut(pet.name, Math.max(3, cellWidth - 1))) });
  }

  if (over > 0) {
    rows[1]!.push({ x: Math.max(0, width - 4), text: u.muted(`+${over}`) });
  }

  return rows.map((items) => {
    let line = '';
    let col = 0;
    for (const it of items.sort((a, b) => a.x - b.x)) {
      if (it.x < col) continue;
      line += ' '.repeat(it.x - col) + it.text;
      col = it.x + displayWidth(it.text);
    }
    return line;
  });
}

/** The top bar: identity, liveness, the counts that matter, the clock. */
function header(u: Ui, snap: WatchSnapshot, state: WatchViewState): string[] {
  const s = snap.status;
  const blocked = s.openConflicts.filter((c) => c.verdict === 'block').length;
  const warns = s.openConflicts.length - blocked;

  const mark = u.paint.gradient('AVISE', u.theme.brand, u.theme.brandAlt, { bold: true });
  // The dot breathes whether or not data changed, so a frozen view is
  // visibly frozen rather than merely indistinguishable from a quiet one.
  const live = breathe(state.elapsed, 2000) > 0.45 ? u.ok(u.g.ok) : u.muted(u.g.ok);

  const bits: string[] = [
    `${live} ${u.muted('live')}`,
    `${u.accent(String(s.agents.length))} ${u.muted(s.agents.length === 1 ? 'agent' : 'agents')}`,
    `${u.ok(String(s.heldScopes.length))} ${u.muted('held')}`,
  ];
  if (blocked > 0) bits.push(u.danger(`${u.g.blocked} ${blocked} blocked`));
  if (warns > 0) bits.push(u.warn(`${u.g.warn} ${warns} warn`));
  if (s.expiringSoon.length > 0) {
    bits.push(u.warn(`${s.expiringSoon.length} lapsing`));
  }
  bits.push(u.muted(u.theme.name));

  const clock = u.muted(new Date(state.now).toTimeString().slice(0, 8));
  const sep = u.muted(`  ${u.g.bullet}  `);

  // Drop status bits from the right until the bar fits. The ordering above
  // is therefore a priority ordering: liveness and counts survive a narrow
  // terminal, the theme name does not. A bar that overflows is worse than a
  // short one, because the clock is what falls off and the clock is how you
  // tell a live view from a frozen one.
  let shown = [...bits];
  let left = '';
  for (;;) {
    left = `  ${mark}  ${shown.join(sep)}`;
    if (displayWidth(left) + displayWidth(clock) + 3 <= u.width || shown.length <= 1) break;
    shown.pop();
  }
  const gap = Math.max(1, u.width - displayWidth(left) - displayWidth(clock) - 1);

  return [u.cut(left + ' '.repeat(gap) + clock, u.width), u.border(u.g.h.repeat(u.width))];
}

/**
 * The mission as a single line, always on screen.
 *
 * It used to be the first of the scrolling sections, which inverted the
 * priority at short heights: on a 14-row terminal five lines of mission text
 * pushed an open BLOCK off the screen entirely. The mission is reference
 * material -- it changes once a day -- while a block is the thing that needs
 * someone *now*, so the mission is pinned to one row here and the full text
 * moved behind 'm'.
 */
function missionLine(u: Ui, snap: WatchSnapshot): string {
  const m = snap.status.mission;
  if (!m) {
    return u.cut(
      `  ${u.warn('MISSION')}  ${u.muted('none set -- agents do not know what is out of scope')}`,
      u.width,
    );
  }
  const tag = u.muted('MISSION');
  const extra =
    m.nonGoals.length > 0 ? u.muted(`  (${m.nonGoals.length} non-goals, m)`) : u.muted('  (m)');
  const room = u.width - 13 - displayWidth(extra);
  return u.cut(`  ${tag}  ${u.cut(m.goal, Math.max(10, room))}${extra}`, u.width);
}

function missionBlock(u: Ui, snap: WatchSnapshot): string[] {
  const m = snap.status.mission;
  if (!m) {
    return [
      u.heading('mission', 'none set'),
      `  ${u.muted('No mission. Agents have nothing saying what is out of scope.')}`,
    ];
  }
  const out = [u.heading('mission'), `  ${u.bold(u.cut(m.goal, u.width - 4))}`];
  for (const c of m.constraints.slice(0, 2)) {
    out.push(`  ${u.muted('must:')} ${u.cut(c, u.width - 10)}`);
  }
  for (const n of m.nonGoals.slice(0, 2)) {
    out.push(`  ${u.danger('not:')}  ${u.cut(n, u.width - 10)}`);
  }
  return out;
}

function agentsBlock(u: Ui, pets: readonly Resolved[], state: WatchViewState): string[] {
  if (pets.length === 0) return [];
  const rows = pets.map((p) => {
    const color = moodColor(p.mood, u.theme);
    const face = faceAt(speciesFor(p.agentId), p.mood, state.elapsed, p.seed);
    const busy =
      p.mood === 'working' || p.mood === 'booting' || p.mood === 'waiting'
        ? u.paint.fg(spinner(p.mood === 'booting' ? 'braille' : 'pulse', state.elapsed, u.caps, p.seed), color)
        : ' ';
    return [
      u.paint.fg(face, color),
      p.name,
      `${busy} ${u.paint.fg(moodLabel(p.mood), color)}`,
      p.heldScopes > 0 ? u.ok(String(p.heldScopes)) : u.muted('0'),
      p.openIntents > 0 ? String(p.openIntents) : u.muted('0'),
      u.muted(`${formatDuration(state.now - p.lastSeenAt)} ago`),
    ];
  });
  // Six columns need about 70 columns of terminal before `table` has to
  // squeeze them below its six-column floor, at which point the row is wider
  // than the screen. Fewer columns beats a row that does not fit: the pet,
  // the name and the state are the three that carry the meaning.
  const narrow = u.width < 72;
  const headers = narrow
    ? ['', 'NAME', 'STATE']
    : ['', 'NAME', 'STATE', 'HELD', 'OPEN', 'LAST SEEN'];
  return [
    u.heading('agents', pets.length),
    ...u.table(headers, narrow ? rows.map((r) => r.slice(0, 3)) : rows, {
      align: narrow
        ? ['left', 'left', 'left']
        : ['left', 'left', 'left', 'right', 'right', 'right'],
    }),
  ];
}

function heldBlock(u: Ui, snap: WatchSnapshot, state: WatchViewState, limit: number): string[] {
  const held = snap.status.heldScopes;
  if (held.length === 0) {
    return [u.heading('held scopes', 0), `  ${u.muted('nothing claimed; every scope is free')}`];
  }
  const LEASE = 30 * 60_000;
  const rows = held.slice(0, limit).map((h) => {
    const left = h.expiresAt - state.now;
    const frac = Math.max(0, Math.min(1, left / LEASE));
    const color = left < 5 * 60_000 ? u.theme.danger : left < 15 * 60_000 ? u.theme.warn : u.theme.ok;
    return [
      u.accent(h.scope.normKey),
      h.scope.operation,
      h.agentName ?? h.agentId,
      `${u.paint.fg(bar(frac, 8, u.caps), color)} ${u.paint.fg(formatDuration(Math.max(0, left)), color)}`,
      h.intentSummary ?? u.muted('-'),
    ];
  });
  const out = [
    u.heading('held scopes', held.length),
    ...u.table(['SCOPE', 'OP', 'AGENT', 'LEASE', 'INTENT'], rows, {
      truncateFrom: ['start', 'end', 'end', 'end', 'end'],
    }),
  ];
  if (held.length > limit) out.push(`  ${u.muted(`+${held.length - limit} more`)}`);
  return out;
}

function conflictsBlock(
  u: Ui,
  snap: WatchSnapshot,
  state: WatchViewState,
  limit: number,
): string[] {
  const list = snap.status.openConflicts;
  if (list.length === 0) {
    return [u.heading('conflicts', 0), `  ${u.muted('none outstanding')}`];
  }
  const out = [u.heading('conflicts', list.length)];
  const names = new Map(snap.status.agents.map((a) => [a.id, a.name]));
  // Which scopes are still actually held. A conflict record stays open until
  // somebody arbitrates it, so once the holder announces done the board
  // keeps saying "agent-A holds MODIFY" about a lease that no longer
  // exists. The record is real; the present tense is not.
  const stillHeld = new Set(snap.status.heldScopes.map((h) => h.scope.normKey));

  list.slice(0, limit).forEach((c, i) => {
    const isSel = i === state.selected;
    const stale = !stillHeld.has(c.normKey);
    const color = stale
      ? u.theme.muted
      : c.verdict === 'block'
        ? u.theme.danger
        : u.theme.warn;
    const tag = u.paint.fg(
      stale ? 'STALE' : c.verdict === 'block' ? 'BLOCK' : 'WARN ',
      color,
      { bold: !stale },
    );
    // The selected row carries a bright caret rather than a reversed
    // background: reverse video collides unpredictably with user themes.
    const caret = isSel ? u.paint.fg(u.g.arrow, u.theme.brand, { bold: true }) : ' ';
    // The rule name used to be appended after the scope was cut to a fixed
    // budget, so a long rule pushed the line past the right edge. Measure
    // the parts that cannot shrink, then give the scope what is left.
    // Compose, then cut the whole line. Budgeting the scope alone left the
    // rule name free to overflow: at 40 columns "mutation-vs-destructive"
    // is most of the row on its own, and a per-part floor of 8 columns for
    // the scope put the line 5 columns past the edge.
    const rule = `  (${c.rule})`;
    const room = u.width - 11 - displayWidth(rule);
    const scope = u.cut(c.normKey, Math.max(8, room), 'start');
    out.push(u.cut(`  ${caret} ${tag} ${u.accent(scope)}${u.muted(rule)}`, u.width));
    const detail =
      `${names.get(c.incomingAgentId) ?? c.incomingAgentId} wants ${c.incomingOperation}, ` +
      `${names.get(c.holderAgentId) ?? c.holderAgentId} ` +
      `${stale ? 'held' : 'holds'} ${c.holderOperation}` +
      `  ${u.g.bullet} ${formatDuration(state.now - c.detectedAt)} ago` +
      (stale ? `  ${u.g.bullet} lease released` : '');
    out.push(u.cut(`      ${u.muted(detail)}`, u.width));
    if (isSel) {
      out.push(
        u.cut(
          `      ${u.bold('a')}${u.muted(' allow')}   ${u.bold('d')}${u.muted(' deny')}   ` +
            u.muted(`id ${c.id.slice(0, 8)}`),
          u.width,
        ),
      );
    }
  });
  if (list.length > limit) out.push(`  ${u.muted(`+${list.length - limit} more`)}`);
  return out;
}

const EVENT_FACE: Readonly<Record<string, string>> = Object.freeze({
  'agent.registered': 'joined',
  'agent.token.issued': 'token',
  'intent.status': 'status',
  'intent.declared': 'declared',
  'claim.granted': 'claimed',
  'claim.denied': 'DENIED',
  'claim.released': 'released',
  'claim.expired': 'expired',
  'conflict.detected': 'CONFLICT',
  'conflict.resolved': 'resolved',
  'decision.added': 'decided',
  'intent.done': 'done',
  'mission.set': 'mission',
});

function activityBlock(u: Ui, snap: WatchSnapshot, state: WatchViewState, limit: number): string[] {
  if (limit <= 0) return [];
  const names = new Map(snap.status.agents.map((a) => [a.id, a.name]));
  const recent = [...snap.events].sort((a, b) => b.seq - a.seq).slice(0, limit);
  if (recent.length === 0) {
    return [u.heading('activity'), `  ${u.muted('nothing yet')}`];
  }
  const out = [u.heading('activity')];
  for (const e of recent) {
    const label = EVENT_FACE[e.type] ?? e.type;
    const color =
      e.type === 'conflict.detected' || e.type === 'claim.denied'
        ? u.theme.danger
        : e.type === 'claim.expired'
          ? u.theme.warn
          : e.type === 'intent.done' || e.type === 'conflict.resolved'
            ? u.theme.ok
            : u.theme.muted;
    const who = names.get(e.actor) ?? (e.actor === 'human' ? 'human' : e.actor.slice(0, 8));
    const when = formatDuration(state.now - e.at);
    out.push(
      `  ${u.muted(pad(when, 6, 'right'))}  ${u.paint.fg(pad(label, 9), color)} ${u.muted(who)}`,
    );
  }
  return out;
}

const HELP: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['q / Ctrl-C', 'quit'],
  ['↑ ↓ / j k', 'select a conflict'],
  ['a', 'allow the selected conflict'],
  ['d', 'deny the selected conflict'],
  ['m', 'the full mission'],
  ['t', 'next theme'],
  ['p', 'pets on / off'],
  ['r', 'reread the ledger now'],
  ['?', 'this help'],
]);

function footer(u: Ui, state: WatchViewState): string[] {
  if (!u.caps.interactive) {
    // A still frame in a pipe or a log. Offering keystrokes there would be
    // telling the reader to press keys at a file.
    return [
      u.border(u.g.h.repeat(u.width)),
      u.cut(`  ${u.muted('a snapshot. Run \"avise watch\" in a terminal for the live view.')}`, u.width),
    ];
  }
  if (state.flash !== null) {
    // Bound, not pulled off the object: `const p = u.danger` loses its
    // receiver and throws on the next call. The type checker is happy with
    // it, so only running the line catches it.
    const paint =
      state.flashLevel === 'error'
        ? (t: string) => u.danger(t)
        : state.flashLevel === 'warn'
          ? (t: string) => u.warn(t)
          : (t: string) => u.ok(t);
    return [u.border(u.g.h.repeat(u.width)), u.cut(`  ${paint(state.flash)}`, u.width)];
  }
  // The arrows are spelled with the glyph set, not literal U+2191: on a
  // console without Unicode they would render as two replacement boxes in
  // the one line that is meant to teach the controls.
  const sel = u.caps.unicode ? '↑↓' : 'jk';
  const keys = [
    `${u.bold('q')}${u.muted(' quit')}`,
    `${u.bold(sel)}${u.muted(' select')}`,
    `${u.bold('a')}${u.muted('/')}${u.bold('d')}${u.muted(' arbitrate')}`,
    `${u.bold('m')}${u.muted(' mission')}`,
    `${u.bold('t')}${u.muted(' theme')}`,
    `${u.bold('p')}${u.muted(' pets')}`,
    `${u.bold('?')}${u.muted(' help')}`,
  ];
  let shown = [...keys];
  let line = '';
  for (;;) {
    line = `  ${shown.join(u.muted('   '))}`;
    if (displayWidth(line) <= u.width || shown.length <= 1) break;
    shown.pop();
  }
  return [u.border(u.g.h.repeat(u.width)), line];
}

/**
 * The whole screen, as lines.
 *
 * Pure: the same snapshot and state always produce the same frame. The height
 * is a parameter because the layout gives away the optional sections first
 * when the terminal is short, and that decision has to be testable.
 */
export function frame(
  u: Ui,
  snap: WatchSnapshot,
  state: WatchViewState,
  height: number,
): string[] {
  const pets = resolvePets(snap);

  if (state.showMission) {
    const m = snap.status.mission;
    const body = m
      ? [
          u.bold('Goal'),
          ...wrap(m.goal, u.width - 10).map((l) => `  ${l}`),
          ...(m.constraints.length > 0 ? ['', u.bold('Constraints')] : []),
          ...m.constraints.flatMap((c) => wrap(c, u.width - 12).map((l, i) => (i === 0 ? `  ${u.ok(u.g.bullet)} ${l}` : `    ${l}`))),
          ...(m.nonGoals.length > 0 ? ['', u.bold('Non-goals')] : []),
          ...m.nonGoals.flatMap((n) => wrap(n, u.width - 12).map((l, i) => (i === 0 ? `  ${u.danger(u.g.error)} ${l}` : `    ${l}`))),
          '',
          u.muted(`set by ${m.setBy}, ${formatDuration(state.now - m.setAt)} ago`),
        ]
      : [
          u.warn('No mission is set.'),
          '',
          u.muted('Agents have nothing telling them what is out of scope. Set one:'),
          '  avise mission set "<goal>" --non-goal "<out of scope>"',
        ];
    return [
      ...header(u, snap, state),
      '',
      ...u.panel(body, { title: 'mission', color: u.theme.brand }),
      '',
      `  ${u.muted('any key to close')}`,
    ];
  }

  if (state.showHelp) {
    const body = [
      ...u.kv(HELP.map(([k, v]) => [k, v] as const)),
      '',
      `  ${u.muted(`themes: ${themeNames().join(', ')}`)}`,
      `  ${u.muted('set AVISE_THEME to start in one')}`,
    ];
    return [
      ...header(u, snap, state),
      '',
      ...u.panel(body, { title: 'keys', color: u.theme.brand }),
      '',
      `  ${u.muted('any key to close')}`,
    ];
  }

  const top = header(u, snap, state);
  const bottom = footer(u, state);
  const petRows = state.showPets ? [...paddock(u, pets, state), ''] : [];

  // Budget the rows. The sections a supervisor is actually watching get the
  // space first; activity is what shrinks, because it is history and history
  // keeps. Each block is laid out in full and then given a trailing blank, so
  // the leftover is computed once from real heights rather than guessed at
  // per section -- guessing is what left three blank rows under a one-line
  // activity feed.
  const chrome = top.length + bottom.length + petRows.length + 1;
  // Conflicts first: that ordering is the difference between a dashboard and
  // a decoration. Held scopes and agents answer "who is doing what"; the feed
  // is history and goes last because history keeps.
  const priority = [
    conflictsBlock(u, snap, state, 4),
    agentsBlock(u, pets, state),
    heldBlock(u, snap, state, 6),
  ].filter((b) => b.length > 0);

  const body: string[] = [];
  let left = Math.max(0, height - chrome);
  for (const block of priority) {
    if (left <= 1) break;
    // Reserve one row for the blank that follows, so a block never lands
    // flush against the next heading.
    const slice = block.slice(0, left - 1);
    // A heading with nothing under it is worse than no section: it claims
    // there is something to see and then shows an empty row.
    if (slice.length < 2) break;
    body.push(...slice, '');
    left -= slice.length + 1;
  }

  // Whatever survives goes to the feed, heading included.
  if (left > 2) {
    const feed = activityBlock(u, snap, state, left - 1);
    const slice = feed.slice(0, left);
    body.push(...slice);
    left -= slice.length;
  }

  return [...top, missionLine(u, snap), ...petRows, ...body, ...Array<string>(Math.max(0, left)).fill(''), ...bottom];
}

export function stillFrame(u: Ui, snap: WatchSnapshot, now: number): string[] {
  return frame(
    u,
    snap,
    {
      selected: -1,
      showPets: false,
      showHelp: false,
      showMission: false,
      flash: null,
      flashLevel: 'ok',
      elapsed: 0,
      now,
    },
    28,
  );
}

function readSnapshot(ledger: Ledger): WatchSnapshot {
  // Expire first: a view that shows a lapsed lease as held is lying, and the
  // expiry sweep is what the tools do on every call anyway.
  ledger.expireStaleLeases();
  const status = ledger.status();
  const events = ledger.events(0).slice(-40);
  const lastDoneAt = new Map<string, number>();
  for (const e of events) {
    if (e.type === 'intent.done') lastDoneAt.set(e.actor, e.at);
  }
  return { status, events, lastDoneAt };
}

export interface RunWatchOptions {
  readonly ledger: Ledger;
  /** Animation frame interval. */
  readonly frameMs?: number;
  /** How often the ledger is re-read. */
  readonly pollMs?: number;
  /** Stop after this many ms. For tests and for `--once`. */
  readonly durationMs?: number;
  readonly theme?: string;
}

/**
 * Open the live view and block until the user quits.
 *
 * Resolves rather than calling `process.exit`, so a caller can close the
 * ledger and let node exit on its own. A view that exits the process cannot
 * be composed and cannot be tested.
 */
export async function runWatch(opts: RunWatchOptions): Promise<void> {
  const { ledger } = opts;
  const frameMs = opts.frameMs ?? 90;
  const pollMs = opts.pollMs ?? 400;

  const caps = stdoutCapabilities();
  let theme: Theme = resolveTheme(opts.theme ?? process.env['AVISE_THEME']);
  let u = new Ui(caps, theme);

  if (!canRunLive(caps)) {
    const snap = readSnapshot(ledger);
    process.stdout.write(stillFrame(u, snap, Date.now()).join('\n') + '\n');
    return;
  }

  const screen = new Screen();
  const started = Date.now();
  let snap = readSnapshot(ledger);
  let state: WatchViewState = {
    selected: snap.status.openConflicts.length > 0 ? 0 : -1,
    showPets: true,
    showHelp: false,
    showMission: false,
    flash: null,
    flashLevel: 'ok',
    elapsed: 0,
    now: started,
  };
  let flashUntil = 0;
  let done!: () => void;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });

  const flash = (text: string, level: 'ok' | 'warn' | 'error'): void => {
    state = { ...state, flash: text, flashLevel: level };
    flashUntil = Date.now() + 4000;
  };

  const arbitrate = (decision: 'allow' | 'deny'): void => {
    const list = snap.status.openConflicts;
    const c = list[state.selected];
    if (!c) {
      flash('No conflict selected.', 'warn');
      return;
    }
    try {
      ledger.resolveConflict(c.id, decision, 'human');
      snap = readSnapshot(ledger);
      const max = snap.status.openConflicts.length - 1;
      state = { ...state, selected: Math.min(state.selected, max) };
      flash(`${decision === 'allow' ? 'Allowed' : 'Denied'} ${c.normKey}.`, decision === 'allow' ? 'ok' : 'warn');
    } catch (err) {
      flash(`Could not resolve: ${(err as Error).message}`, 'error');
    }
  };

  // Declared before the key handler is installed, not after. `screen.start()`
  // begins delivering keystrokes immediately, and the timers below are
  // created a few statements later: a 'q' arriving in that window reached a
  // `clearInterval(tick)` whose binding was still uninitialised, and the
  // ReferenceError escaped before teardown ran -- leaving the terminal in raw
  // mode with no cursor, which is the one outcome this whole module exists to
  // avoid.
  let tick: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  let stopAt: NodeJS.Timeout | undefined;

  const quit = (): void => {
    if (tick) clearInterval(tick);
    if (poll) clearInterval(poll);
    if (stopAt) clearTimeout(stopAt);
    screen.stop();
    done();
  };

  screen.onKey((k: Key) => {
    if (state.showHelp || state.showMission) {
      state = { ...state, showHelp: false, showMission: false };
      return;
    }
    if (k.name === 'ctrl-c' || (k.name === 'char' && k.ch === 'q')) {
      quit();
      return;
    }
    const count = snap.status.openConflicts.length;
    const move = (d: number): void => {
      if (count === 0) return;
      const next = state.selected < 0 ? 0 : (state.selected + d + count) % count;
      state = { ...state, selected: next };
    };
    if (k.name === 'up' || (k.name === 'char' && k.ch === 'k')) move(-1);
    else if (k.name === 'down' || (k.name === 'char' && k.ch === 'j')) move(1);
    else if (k.name === 'char' && k.ch === 'a') arbitrate('allow');
    else if (k.name === 'char' && k.ch === 'd') arbitrate('deny');
    else if (k.name === 'char' && k.ch === 'p') state = { ...state, showPets: !state.showPets };
    else if (k.name === 'char' && k.ch === '?') state = { ...state, showHelp: true };
    else if (k.name === 'char' && k.ch === 'm') state = { ...state, showMission: true };
    else if (k.name === 'char' && k.ch === 'r') {
      snap = readSnapshot(ledger);
      flash('Reread the ledger.', 'ok');
    } else if (k.name === 'char' && k.ch === 't') {
      const names = themeNames();
      const next = names[(names.indexOf(theme.name) + 1) % names.length] as string;
      theme = resolveTheme(next);
      u = new Ui(caps, theme);
      flash(`Theme: ${next}`, 'ok');
    }
  });

  screen.onResized(() => {
    // The Ui caches the width it was built with, so a resize needs a new one.
    u = new Ui({ ...caps, width: Math.max(40, Math.min(200, screen.columns)) }, theme);
  });

  screen.start();

  const draw = (): void => {
    const now = Date.now();
    if (state.flash !== null && now > flashUntil) state = { ...state, flash: null };
    state = { ...state, elapsed: now - started, now };
    screen.render(frame(u, snap, state, screen.rows));
  };

  tick = setInterval(draw, frameMs);
  poll = setInterval(() => {
    snap = readSnapshot(ledger);
    if (state.selected >= snap.status.openConflicts.length) {
      state = { ...state, selected: snap.status.openConflicts.length - 1 };
    }
  }, pollMs);
  if (opts.durationMs !== undefined) stopAt = setTimeout(quit, opts.durationMs);

  draw();
  await finished;
}
