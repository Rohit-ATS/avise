#!/usr/bin/env node
import { openLedger, type Ledger } from '@avise/ledger';
import { ensureDbDir, resolvePaths } from '@avise/server';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { arbitrate, doctor, guard, missionSet, missionShow, status } from './commands.js';
import { init, renderInit } from './init.js';
import { parseRelayUrl, runMcpLocal, runMcpRelay } from './mcp.js';
import { ui } from './ui/index.js';
import { checkRelay } from './relay-doctor.js';
import { runWatch } from './watch.js';

const USAGE = `avise — coordination for parallel AI coding agents

Usage:
  avise init [--strict] [--db <path>]        detect agents, wire up MCP, write AVISE.md
  avise status                               agents, held scopes, open conflicts
  avise watch [--theme <name>] [--for <s>]   the same, live and redrawing
  avise mission show                         print the current mission
  avise mission set <goal> [--constraint X] [--non-goal Y]
  avise guard --agent <id> --file <path>     exit 0 if a held claim covers the file
  avise arbitrate <conflict-id> --allow | --deny [--note <text>]
  avise doctor [--relay <url> --token <tok>] check the install, and say how to fix it
  avise mcp [--db <path>]                    serve MCP over stdio, local ledger
  avise mcp --relay <url> --token <tok>      the same, proxied to a relay

Options:
  --theme <name> aurora, midnight, ember, daylight or clarity. Also $AVISE_THEME.
  --for <secs>  close "avise watch" after this long. For demos and CI.
  --db <path>   ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --relay <url> coordinate through an "avise-server --http" relay instead of a
                local ledger file. For "avise mcp" and "avise doctor".
  --token <tok> the relay's join token, printed by the relay on startup.
  -h, --help    show this
  -v, --version show the version

Two agents must share one ledger to see each other. In separate git worktrees
that means passing the same --db to each, since each worktree has its own root.

"avise mcp" is the MCP server. With no --relay it serves this repository's
own ledger over stdio, which is what an agent on one machine needs; that is
the command to put in an MCP client's config, and "avise init" writes it for
the agents it finds.

Across machines agents share a relay instead. "avise mcp --relay" serves the
same tools over the same stdio, but proxies every call to the relay and keeps
no ledger and no cache of its own — for agents whose MCP client cannot speak
the HTTP transport. If the relay cannot be reached, its tools refuse — they
never report "clear", because a write must not be approved by a referee that
was not consulted.
`;

/**
 * The version is read from this package's own package.json rather than kept in
 * a constant here.
 *
 * A constant is a second place for the version to live, and nothing keeps the
 * two in step: the release workflow's guard refuses to publish when a tag
 * disagrees with the five packages' package.json files, and it has no idea
 * this file exists. So a constant drifts silently and `avise --version` starts
 * lying about which build you are running -- which is the one question it is
 * asked, usually while someone is reporting a bug.
 *
 * `../package.json` resolves the same way in both layouts that matter: from a
 * clone it is packages/cli/package.json, and from an install it is the
 * installed package's own manifest, since npm always ships package.json
 * whatever `files` says.
 */
function readVersion(): string {
  const manifest = new URL('../package.json', import.meta.url);
  let raw: string;
  try {
    raw = readFileSync(manifest, 'utf8');
  } catch (err) {
    fail(
      `could not read its own package.json at ${manifest.pathname}: ${(err as Error).message}`,
      'That means this install is incomplete. Reinstall avise.',
    );
  }
  let version: unknown;
  try {
    version = (JSON.parse(raw) as { version?: unknown }).version;
  } catch (err) {
    fail(`its own package.json is not valid JSON: ${(err as Error).message}`);
  }
  // Refused rather than guessed at. Printing a placeholder would be worse than
  // failing: it reads as a real answer, and it is the answer somebody pastes
  // into a bug report.
  if (typeof version !== 'string' || version.trim() === '') {
    fail('its own package.json has no version field', 'That means this install is incomplete.');
  }
  return version;
}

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
      allow: { type: 'boolean', default: false },
      deny: { type: 'boolean', default: false },
      note: { type: 'string' },
      relay: { type: 'string' },
      token: { type: 'string' },
      constraint: { type: 'string', multiple: true },
      'non-goal': { type: 'string', multiple: true },
      author: { type: 'string' },
      theme: { type: 'string' },
      for: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });
} catch (err) {
  fail((err as Error).message, 'Run `avise --help` for the available commands.');
}

const { values, positionals } = parsed;
const command = positionals[0];

// Before the help branch, and that order is the whole fix. `--version` carries
// no positional, so `command === undefined` held first and printed the usage
// block with exit 2 -- the version check below it was unreachable for the one
// invocation anybody writes. A flag the help text documents answered with the
// help text, under a failing exit code, reads as a broken install.
if (values.version) {
  process.stdout.write(`${readVersion()}\n`);
  process.exit(0);
}
if (values.help || command === undefined || command === 'help') {
  process.stdout.write(USAGE);
  process.exit(command === undefined && !values.help ? 2 : 0);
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
    emit(withLedger((ledger) => status(ledger, Date.now(), ui())));
    break;

  case 'watch': {
    const paths = resolvePaths({ ...dbOpt });
    ensureDbDir(paths.dbPath);
    let watchLedger: Ledger;
    try {
      watchLedger = openLedger(paths.dbPath);
    } catch (err) {
      fail(
        `could not open the ledger at ${paths.dbPath}: ${(err as Error).message}`,
        'Run `avise init` to create it, or `avise doctor` for a full check.',
      );
    }
    const secs = values.for === undefined ? undefined : Number(values.for);
    if (secs !== undefined && (!Number.isFinite(secs) || secs <= 0)) {
      fail(`--for wants a number of seconds, not "${values.for}"`, 'Try --for 30.');
    }
    try {
      await runWatch({
        ledger: watchLedger,
        ...(values.theme !== undefined ? { theme: values.theme } : {}),
        ...(secs !== undefined ? { durationMs: secs * 1000 } : {}),
      });
    } finally {
      watchLedger.close();
    }
    process.exit(0);
    break;
  }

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
    // No --relay is the single-machine case, not a mistake: serve this
    // repository's own ledger. Requiring a relay here meant `avise mcp`
    // failed outright, and sent someone coordinating two agents on one
    // laptop off to stand up a server they do not need.
    if (values.relay === undefined) {
      if (values.token !== undefined) {
        fail(
          '--token has no meaning without --relay',
          'The token authenticates the network hop to a relay. Local stdio ' +
            'carries no credential: the process boundary is the credential.',
        );
      }
      // Never `emit`: stdout belongs to the MCP protocol from here on.
      await runMcpLocal(dbOpt);
      break;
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
      emit(doctor(null, null, { ...dbOpt, relay: { url: relay.url, checks } }, ui()));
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
      emit(doctor(ledger, ledgerError, { ...dbOpt }, ui()));
    } finally {
      ledger?.close();
    }
    break;
  }

  default:
    fail(`unknown command "${command}"`, 'Run `avise --help` for the available commands.');
}
