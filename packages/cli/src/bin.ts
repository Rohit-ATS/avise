#!/usr/bin/env node
import { GUARD_EXIT } from '@avise/core';
import { openLedger, type Ledger } from '@avise/ledger';
import { ensureDbDir, loadPolicy, resolvePaths } from '@avise/server';
import { parseArgs } from 'node:util';
import { arbitrate, doctor, missionSet, missionShow, status } from './commands.js';
import { explain, guard } from './guard.js';
import { init, renderInit } from './init.js';
import { blame, replay, resolveSinceWindow } from './replay.js';
import { health } from './health.js';
import { runDash } from './dash.js';
import { parseRelayUrl, runMcpRelay } from './mcp.js';
import { checkRelay } from './relay-doctor.js';

const USAGE = `avise — coordination for parallel AI coding agents

Usage:
  avise init [--strict] [--db <path>]        detect agents, wire up MCP, write AVISE.md
  avise status                               agents, held scopes, open conflicts
  avise mission show                         print the current mission
  avise mission set <goal> [--constraint X] [--non-goal Y]
  avise guard --agent <id> --file <path>     exit 0 if a held claim covers the file
  avise guard --explain <path> [--agent <id>]  why a write there would be refused
  avise replay [--json]                      what happened, in order, with durations
  avise replay --since <ref>                 scoped to a git ref, or a <a>..<b> range
  avise replay --conflict <id>               one conflict, end to end
  avise blame <path> [--json]                who claimed this scope, under which intent
  avise arbitrate <conflict-id> --allow | --deny [--note <text>]
  avise dash [--port <n>]                    a visual fleet view in the browser
  avise health [--json]                      whether avise is working, from this ledger
  avise doctor [--relay <url> --token <tok>] check the install, and say how to fix it
  avise mcp --relay <url> --token <tok>      serve MCP over stdio via a relay

Options:
  --db <path>   ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --override    allow a write avise would refuse, and record it as an override
  --relay <url> coordinate through an "avise-server --http" relay instead of a
                local ledger file. For "avise mcp", "avise doctor" and
                "avise dash".
  --port <n>    port for "avise dash". Default: an ephemeral one, printed.
  --host <addr> bind address for "avise dash". Default 127.0.0.1. The dash has
                no authentication of its own; keep it on loopback.
  --token <tok> the relay's join token, printed by the relay on startup.
  -h, --help    show this
  -v, --version show the version

Two agents must share one ledger to see each other. In separate git worktrees
that means passing the same --db to each, since each worktree has its own root.

"guard" is what the two strict-mode hooks consult, and its exit codes are a
contract they read differently on purpose:

  0  allowed    a held claim covers it, or [paths] policy exempts it
  1  refused    a definite "nothing covers this file"
  2  usage      the caller is wrong, not the repository
  3  undecided  the referee could not reach a verdict at all

A WRITE fails closed: anything but 0 refuses it, because the referee must not
approve what it could not check. A COMMIT fails open on 2 and 3: a broken
referee must never stop a person from saving their work. 1 refuses both. The
asymmetry is deliberate and is spelled out in docs/enforcement.md.

Every refusal and every override appends an event and increments a counter.
"avise doctor" reports the override rate: above roughly 20% the matrix is
wrong rather than the agents, and the fix is to widen [paths] in
.avise/policy.toml or to file the refusal as a bug — never to remove the
hooks. "avise guard --explain <path>" says why a write there would be
refused, exits 0 whatever the answer, and records nothing.

Across machines they share a relay instead. "avise mcp" is for agents whose
MCP client cannot speak the HTTP transport: it serves MCP over stdio and
proxies every call to the relay, keeping no ledger and no cache of its own. If
the relay cannot be reached, its tools refuse — they never report "clear",
because a write must not be approved by a referee that was not consulted.

"dash" serves the same facts as a page: every agent's derived state, its held
scopes with lease countdowns, the collisions, and the event log scrubbable
backwards. It reads the ledger through the same seam the tools use, so it works
against a local ledger and against a relay unchanged. It is read-only with one
exception — arbitrating a blocked collision, which goes through "avise
arbitrate" and is offered only for a local ledger. An agent's state is DERIVED
from the log, because avise never sees a process: see packages/dash/README.md
for the seven states and what each one is inferred from.

"health" is the other half of "doctor". doctor says whether avise is INSTALLED —
the ledger opens, the configs point at it, the hooks are wired — and every one
of those checks passes on a repository where no agent has declared anything in
a week. health says whether it is being USED, as six numbers out of this
ledger, each with its healthy range and what to do when it is outside it. A
number with no observations behind it reads "not measured", never a flattering
zero. It is local by construction: no network, no telemetry, nothing phoned
home. The maintainer sees it only if you paste it, and it may contain paths and
intent summaries, so that is your call and never ours.

"replay" and "blame" read the ledger and never write to it, so every verdict
avise ever gave can be audited rather than trusted. When the event log has
holes — a crashed agent, a ledger restored from a backup — they say so above
the timeline rather than present a fragment as the whole story. The full
contract, including what the log does NOT contain, is in docs/audit.md.
`;

const VERSION = '0.1.0';

function fail(message: string, hint?: string): never {
  process.stderr.write(`avise: ${message}\n${hint ? `       ${hint}\n` : ''}`);
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      strict: { type: 'boolean', default: false },
      agent: { type: 'string' },
      file: { type: 'string' },
      json: { type: 'boolean', default: false },
      allow: { type: 'boolean', default: false },
      deny: { type: 'boolean', default: false },
      note: { type: 'string' },
      explain: { type: 'boolean', default: false },
      override: { type: 'boolean', default: false },
      since: { type: 'string' },
      conflict: { type: 'string' },
      relay: { type: 'string' },
      token: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      constraint: { type: 'string', multiple: true },
      'non-goal': { type: 'string', multiple: true },
      author: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });
} catch (err) {
  fail((err as Error).message, 'Run `avise --help` for the available commands.');
}

const { values, positionals } = parsed;
const command = positionals[0];

if (values.help || command === undefined || command === 'help') {
  process.stdout.write(USAGE);
  process.exit(command === undefined && !values.help ? 2 : 0);
}
if (values.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

const dbOpt = values.db !== undefined ? { db: values.db } : {};

/** Opens the ledger, or reports why it could not be opened. */
function withLedger<T>(fn: (ledger: Ledger) => T): T {
  try {
    return openAndRun(fn);
  } catch (err) {
    fail(
      (err as Error).message,
      'Run `avise init` to create it, or `avise doctor` for a full check.',
    );
  }
}

/**
 * The same, but throwing.
 *
 * `guard` needs the failure as a value rather than an exit, because for the
 * hooks "could not open the ledger" is a verdict of its own with its own exit
 * code — not the usage error `fail()` reports.
 */
function openAndRun<T>(fn: (ledger: Ledger) => T): T {
  const paths = resolvePaths({ ...dbOpt });
  ensureDbDir(paths.dbPath);
  let ledger: Ledger;
  try {
    ledger = openLedger(paths.dbPath);
  } catch (err) {
    throw new Error(
      `could not open the ledger at ${paths.dbPath}: ${(err as Error).message}`,
    );
  }
  try {
    return fn(ledger);
  } finally {
    ledger.close();
  }
}

/**
 * Runs a guard call, turning "the ledger could not be opened" into a distinct
 * exit code rather than the generic usage failure.
 *
 * This is the pivot the whole asymmetry turns on. The hooks must be able to
 * tell "avise looked and said no" (exit 1) from "avise could not look at all"
 * (exit 3), because the write hook refuses both and the commit hook refuses
 * only the first. Collapsing them into one code would make the commit hook
 * either useless or dangerous, depending on which way it guessed.
 */
function guardOrUndecided(
  run: () => { text: string; code: number },
  undecidedCode: number,
): { text: string; code: number } {
  try {
    return run();
  } catch (err) {
    const paths = resolvePaths({ ...dbOpt });
    return {
      code: undecidedCode,
      text:
        `UNDECIDED  ${paths.dbPath}\n\n` +
        `  avise could not reach a verdict: ${(err as Error).message}\n` +
        '\n' +
        '  This is NOT "no claim covers this file". The referee could not be\n' +
        '  consulted, so it has approved nothing and refused nothing.\n' +
        '\n' +
        '  A write is refused on this; a commit is allowed. Run `avise doctor`,\n' +
        '  or `avise init` to create the ledger.',
    };
  }
}

function emit(result: { text: string; code: number }): never {
  const stream = result.code === 0 ? process.stdout : process.stderr;
  stream.write(`${result.text}\n`);
  process.exit(result.code);
}

switch (command) {
  case 'init': {
    const result = init({ ...dbOpt, strict: values.strict === true });
    process.stdout.write(`${renderInit(result, values.strict === true)}\n`);
    process.exit(0);
    break;
  }

  case 'status':
    emit(withLedger((ledger) => status(ledger)));
    break;

  case 'mission': {
    const sub = positionals[1] ?? 'show';
    if (sub === 'show') {
      emit(withLedger((ledger) => missionShow(ledger)));
    } else if (sub === 'set') {
      const goal = positionals.slice(2).join(' ');
      emit(
        withLedger((ledger) =>
          missionSet(ledger, {
            goal,
            constraints: values.constraint ?? [],
            nonGoals: values['non-goal'] ?? [],
            ...(values.author !== undefined ? { author: values.author } : {}),
          }),
        ),
      );
    } else {
      fail(`unknown mission subcommand "${sub}"`, 'Use: avise mission show | avise mission set');
    }
    break;
  }

  case 'guard': {
    const paths = resolvePaths({ ...dbOpt });
    const policy = loadPolicy(paths.aviseDir);
    // `--explain src/x.ts` is the natural way to type it, so a positional
    // stands in for --file.
    const file = values.file ?? positionals[1];

    if (values.explain === true) {
      if (file === undefined) {
        fail(
          'guard --explain needs a path',
          'avise guard --explain src/payments.ts [--agent <agent-id>]',
        );
      }
      // Asking why is not a write, so this is never undecided-and-refused:
      // if the ledger cannot be opened, say so plainly and exit 0.
      emit(
        guardOrUndecided(
          () =>
            openAndRun((ledger) =>
              explain(ledger, {
                file,
                repoRoot: paths.repoRoot,
                policy,
                ...(values.agent !== undefined ? { agent: values.agent } : {}),
              }),
            ),
          GUARD_EXIT.allowed,
        ),
      );
    }

    if (values.agent === undefined || file === undefined) {
      fail(
        'guard needs both --agent and --file',
        'avise guard --agent <agent-id> --file <path>   |   avise guard --explain <path>',
      );
    }
    emit(
      guardOrUndecided(
        () =>
          openAndRun((ledger) =>
            guard(ledger, {
              agent: values.agent as string,
              file,
              repoRoot: paths.repoRoot,
              policy,
              override: values.override === true,
            }),
          ),
        GUARD_EXIT.undecided,
      ),
    );
    break;
  }

  case 'replay': {
    const since =
      values.since === undefined
        ? undefined
        : resolveSinceWindow(values.since, resolvePaths({ ...dbOpt }).repoRoot);
    if (since !== undefined && 'error' in since) fail(since.error, since.hint);
    emit(
      withLedger((ledger) =>
        replay(ledger, {
          json: values.json === true,
          ...(since !== undefined ? { since } : {}),
          ...(values.conflict !== undefined ? { conflict: values.conflict } : {}),
        }),
      ),
    );
    break;
  }

  case 'blame': {
    const target = positionals.slice(1).join(' ').trim();
    if (target === '') {
      fail(
        'blame needs a path or a scope key',
        'avise blame src/payments.ts   |   avise blame symbol:Payment.charge',
      );
    }
    const paths = resolvePaths({ ...dbOpt });
    emit(
      withLedger((ledger) =>
        blame(ledger, {
          target,
          repoRoot: paths.repoRoot,
          cwd: process.cwd(),
          json: values.json === true,
        }),
      ),
    );
    break;
  }

  case 'arbitrate': {
    const conflictId = positionals[1];
    if (conflictId === undefined) {
      fail('arbitrate needs a conflict id', 'Run `avise status` to list the open conflicts.');
    }
    if (values.allow === values.deny) {
      fail(
        'arbitrate needs exactly one of --allow or --deny',
        `avise arbitrate ${conflictId} --allow | --deny [--note "<why>"]`,
      );
    }
    emit(
      withLedger((ledger) =>
        arbitrate(ledger, {
          conflictId,
          decision: values.allow ? 'allow' : 'deny',
          ...(values.note !== undefined ? { note: values.note } : {}),
          ...(values.author !== undefined ? { by: values.author } : {}),
        }),
      ),
    );
    break;
  }

  case 'mcp': {
    if (values.relay === undefined) {
      fail(
        'mcp needs --relay <url>',
        'avise mcp --relay http://relay.internal:7391 --token <join-token>',
      );
    }
    const relay = parseRelayUrl(values.relay);
    if ('error' in relay) fail(relay.error, relay.hint);
    const token = (values.token ?? '').trim();
    if (token === '') {
      fail(
        'mcp needs --token <tok>',
        'The relay prints a join token on startup. Pass it here; the per-agent ' +
          'token register_agent returns is adopted for every later call.',
      );
    }
    // Never `emit`: stdout belongs to the MCP protocol from here on, and this
    // call does not return until the agent disconnects.
    await runMcpRelay({ url: relay.url, token });
    break;
  }

  case 'dash': {
    let port: number | undefined;
    if (values.port !== undefined) {
      port = Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        fail(`--port must be a port number, not ${JSON.stringify(values.port)}`, 'avise dash --port 7390');
      }
    }

    let relay: { url: string; token: string } | undefined;
    if (values.relay !== undefined) {
      const parsed = parseRelayUrl(values.relay);
      if ('error' in parsed) fail(parsed.error, parsed.hint);
      const token = (values.token ?? '').trim();
      if (token === '') {
        fail(
          'dash --relay needs --token <tok>',
          'Without a token the relay cannot be read, so there is nothing to show. ' +
            'The relay prints a join token on startup.',
        );
      }
      relay = { url: parsed.url, token };
    }

    const running = await runDash({
      ...dbOpt,
      ...(relay !== undefined ? { relay } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(values.host !== undefined ? { host: values.host } : {}),
    });
    process.stdout.write(`${running.banner}\n\nPress Ctrl-C to stop.\n`);

    // Never `emit`: this does not return until the person stops it. Both
    // signals are handled so the port and the ledger handle are released
    // rather than left to the process teardown — a dash restarted in a loop
    // during development should not accumulate either.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, () => {
        void running.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      });
    }
    break;
  }

  case 'health': {
    // No relay mode, and refusing is the honest answer rather than a gap. The
    // health page is six numbers about one ledger; pointed at a relay it would
    // either report on a local file that mode is specifically not supposed to
    // have, or report a fleet's numbers as this machine's. Neither is worth
    // having, and "avise dash --relay" is the cross-machine view.
    if (values.relay !== undefined) {
      fail(
        'health reads a local ledger, so it cannot be pointed at a relay',
        'Run it on the machine that holds the ledger, or use `avise dash --relay <url> --token <tok>` for the fleet view.',
      );
    }
    const paths = resolvePaths({ ...dbOpt });
    emit(
      withLedger((ledger) =>
        health(ledger, { json: values.json === true, dbPath: paths.dbPath }),
      ),
    );
    break;
  }

  case 'doctor': {
    // With a relay configured there is no local ledger, and there is not
    // supposed to be one: opening or creating a file here would invent local
    // state for a mode whose whole point is not having any.
    if (values.relay !== undefined) {
      const relay = parseRelayUrl(values.relay);
      if ('error' in relay) fail(relay.error, relay.hint);
      const token = (values.token ?? '').trim();
      if (token === '') {
        fail(
          'doctor --relay needs --token <tok>',
          'Without a token the relay cannot be asked anything, so auth and clock skew ' +
            'cannot be checked. The relay prints a join token on startup.',
        );
      }
      const checks = await checkRelay({ url: relay.url, token });
      emit(doctor(null, null, { ...dbOpt, relay: { url: relay.url, checks } }));
      break;
    }

    const paths = resolvePaths({ ...dbOpt });
    ensureDbDir(paths.dbPath);
    let ledger: Ledger | null = null;
    let ledgerError: string | null = null;
    try {
      ledger = openLedger(paths.dbPath);
    } catch (err) {
      ledgerError = (err as Error).message;
    }
    try {
      emit(doctor(ledger, ledgerError, { ...dbOpt }));
    } finally {
      ledger?.close();
    }
    break;
  }

  default:
    fail(`unknown command "${command}"`, 'Run `avise --help` for the available commands.');
}
