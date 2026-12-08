#!/usr/bin/env node
import { openLedger, type Ledger } from '@avise/ledger';
import { ensureDbDir, resolvePaths } from '@avise/server';
import { parseArgs } from 'node:util';
import { arbitrate, doctor, guard, missionSet, missionShow, status } from './commands.js';
import { init, renderInit } from './init.js';
import { blame, replay, resolveSinceWindow } from './replay.js';
import { parseRelayUrl, runMcpRelay } from './mcp.js';
import { checkRelay } from './relay-doctor.js';

const USAGE = `avise — coordination for parallel AI coding agents

Usage:
  avise init [--strict] [--db <path>]        detect agents, wire up MCP, write AVISE.md
  avise status                               agents, held scopes, open conflicts
  avise mission show                         print the current mission
  avise mission set <goal> [--constraint X] [--non-goal Y]
  avise guard --agent <id> --file <path>     exit 0 if a held claim covers the file
  avise replay [--json]                      what happened, in order, with durations
  avise replay --since <ref>                 scoped to a git ref, or a <a>..<b> range
  avise replay --conflict <id>               one conflict, end to end
  avise blame <path> [--json]                who claimed this scope, under which intent
  avise arbitrate <conflict-id> --allow | --deny [--note <text>]
  avise doctor [--relay <url> --token <tok>] check the install, and say how to fix it
  avise mcp --relay <url> --token <tok>      serve MCP over stdio via a relay

Options:
  --db <path>   ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --relay <url> coordinate through an "avise-server --http" relay instead of a
                local ledger file. For "avise mcp" and "avise doctor".
  --token <tok> the relay's join token, printed by the relay on startup.
  -h, --help    show this
  -v, --version show the version

Two agents must share one ledger to see each other. In separate git worktrees
that means passing the same --db to each, since each worktree has its own root.

Across machines they share a relay instead. "avise mcp" is for agents whose
MCP client cannot speak the HTTP transport: it serves MCP over stdio and
proxies every call to the relay, keeping no ledger and no cache of its own. If
the relay cannot be reached, its tools refuse — they never report "clear",
because a write must not be approved by a referee that was not consulted.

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
      since: { type: 'string' },
      conflict: { type: 'string' },
      relay: { type: 'string' },
      token: { type: 'string' },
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
  const paths = resolvePaths({ ...dbOpt });
  ensureDbDir(paths.dbPath);
  let ledger: Ledger;
  try {
    ledger = openLedger(paths.dbPath);
  } catch (err) {
    fail(
      `could not open the ledger at ${paths.dbPath}: ${(err as Error).message}`,
      'Run `avise init` to create it, or `avise doctor` for a full check.',
    );
  }
  try {
    return fn(ledger);
  } finally {
    ledger.close();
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
    if (values.agent === undefined || values.file === undefined) {
      fail(
        'guard needs both --agent and --file',
        'avise guard --agent <agent-id> --file <path>',
      );
    }
    const paths = resolvePaths({ ...dbOpt });
    emit(
      withLedger((ledger) =>
        guard(ledger, {
          agent: values.agent as string,
          file: values.file as string,
          repoRoot: paths.repoRoot,
        }),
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
