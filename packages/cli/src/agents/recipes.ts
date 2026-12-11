/**
 * How to launch each agent, and what to trust it with.
 *
 * A recipe is data, not code that runs a process: it says which binary, which
 * argv, which environment and which adapter parses the result. `fleet.ts`
 * does the spawning. That split is what makes "does avise build the right
 * command line for Codex on Windows" a question you can answer with a unit
 * test instead of by launching Codex on Windows.
 *
 * Two rules hold across every recipe, and both are load-bearing:
 *
 *  1. **The prompt travels over stdin, never in argv.** It is attacker-shaped
 *     text — it comes from a human typing, from a file, or from another
 *     agent — and on Windows a `.cmd` shim has to be launched through
 *     `cmd.exe`, whose metacharacters (`&`, `|`, `^`, `%`) would turn a
 *     prompt containing an ampersand into a second command. Over stdin there
 *     is no quoting to get wrong. It also sidesteps the ~32 KiB command-line
 *     limit, which a real prompt with a pasted stack trace reaches easily.
 *  2. **Every other argument is a fixed flag or a validated token.** Session
 *     ids are UUIDs we generated; models and permission modes are matched
 *     against a character class before they are used. Nothing user-shaped
 *     reaches a shell.
 */

import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { claudeAdapter, codexAdapter, plainAdapter, type Adapter } from './protocol.js';

/**
 * What an agent is allowed to do without asking.
 *
 * This is the only genuinely dangerous setting in the fleet, so it is a named
 * scale with a conservative default rather than a boolean that someone sets
 * to `true` once and forgets. It is also drawn in the fleet pane on every
 * frame: "which of these processes can run commands on my machine" is not a
 * question anybody should have to remember the answer to.
 */
export type Trust = 'read' | 'edits' | 'all';

export const TRUST_LEVELS: readonly Trust[] = Object.freeze(['read', 'edits', 'all']);

export function isTrust(v: string): v is Trust {
  return (TRUST_LEVELS as readonly string[]).includes(v);
}

export function describeTrust(t: Trust): string {
  switch (t) {
    case 'read':
      return 'reads and plans only; refuses to write or run anything';
    case 'edits':
      return 'may edit files; refuses to run shell commands';
    case 'all':
      return 'may edit files AND run shell commands without asking';
  }
}

export interface LaunchPlan {
  /** The executable to spawn. Already resolved to an absolute path. */
  readonly bin: string;
  readonly argv: readonly string[];
  /** Overlaid on `process.env`; a null value unsets. */
  readonly env: Readonly<Record<string, string>>;
  /** The prompt, delivered on stdin and closed. */
  readonly stdin: string;
  readonly adapter: Adapter;
}

export interface TurnRequest {
  readonly prompt: string;
  /** The session this turn belongs to. First turn included: we choose it. */
  readonly sessionId: string;
  /** False for the first turn of a session, true for every turn after. */
  readonly resume: boolean;
  readonly trust: Trust;
  readonly model: string | null;
  readonly cwd: string;
  /** Put in the child's environment so the agent can name itself to avise. */
  readonly agentName: string;
  /** The MCP config file to hand the agent, if avise wrote one. */
  readonly mcpConfig: string | null;
}

export interface Recipe {
  readonly id: string;
  readonly label: string;
  /** Binary names to look for on PATH, in order of preference. */
  readonly bins: readonly string[];
  /** Whether a second turn continues the first, or starts cold. */
  readonly resumable: boolean;
  /**
   * Whether this agent announces the end of a turn.
   *
   * It decides what a clean exit means, and getting it wrong is worse in both
   * directions. A structured agent that exits 0 without a result event did
   * *not* finish — it was killed, or printed its usage text, or died on a
   * config error — and calling that "done" misreports the one word a
   * supervisor acts on without looking closer. But an unstructured command
   * has no result event to wait for, so for it the exit *is* the boundary,
   * and demanding one would report every successful run as a failure.
   */
  readonly reportsTurns: boolean;
  /** One line on what avise will and will not get from it. */
  readonly fidelity: string;
  plan(bin: string, req: TurnRequest): LaunchPlan;
}

/** Characters allowed in a value that will be passed as a bare argument. */
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/**
 * A token safe to place in argv, or null.
 *
 * Refusing is the whole point: a model name with a space or a semicolon in it
 * is either a typo or an attempt, and in both cases dropping the flag and
 * running with the agent's own default is better than quoting it and hoping.
 */
export function safeToken(value: string | null): string | null {
  if (value === null) return null;
  const t = value.trim();
  return t !== '' && SAFE_TOKEN.test(t) ? t : null;
}

/**
 * Claude Code's permission mode per trust level.
 *
 * `read` is **not** plan mode, which is the obvious choice and the wrong one.
 * Plan mode bars every state-changing tool call — and avise's own tools
 * change state, because declaring an intent writes to the ledger. A read-trust
 * agent under plan mode therefore cannot register with the referee at all; it
 * runs, does its reading, and stays invisible to avise, which is the one
 * outcome worse than not running it. (Found by running it: the agent politely
 * explained that plan mode barred `register_agent` and wrote a plan file
 * instead.)
 *
 * `default` is the right mode: reads are allowed, anything that touches the
 * repository needs an approval nobody can give, and the avise tools come
 * through on the explicit allowlist below.
 */
const CLAUDE_PERMISSION: Record<Trust, string> = {
  read: 'default',
  edits: 'acceptEdits',
  all: 'bypassPermissions',
};

/**
 * Tools refused outright, per trust level.
 *
 * Belt and braces, and the braces are the point. Without this, `read` is
 * enforced only by the absence of anybody to approve a write — which is true
 * today and is a property of the harness, not of avise. A level that means
 * "cannot write" should refuse writes because it was told to, so that the
 * roster saying `read` is a guarantee rather than an inference about
 * headless mode.
 */
const CLAUDE_DISALLOWED: Record<Trust, readonly string[]> = {
  read: ['Write', 'Edit', 'NotebookEdit', 'Bash', 'PowerShell'],
  edits: ['Bash', 'PowerShell'],
  all: [],
};

export const CLAUDE_RECIPE: Recipe = {
  id: 'claude',
  label: 'Claude Code',
  bins: ['claude'],
  resumable: true,
  reportsTurns: true,
  fidelity: 'full: tool calls, costs and turn boundaries',
  plan(bin, req) {
    const argv: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];
    // `--verbose` is not optional: without it `stream-json` emits only the
    // final result, and a pane that shows nothing until the agent finishes is
    // the exact failure this view exists to prevent.
    if (req.resume) argv.push('--resume', req.sessionId);
    else argv.push('--session-id', req.sessionId);
    argv.push('--permission-mode', CLAUDE_PERMISSION[req.trust]);
    const refused = CLAUDE_DISALLOWED[req.trust];
    // One comma-joined token, not several arguments: the flag is variadic, so
    // separate tokens would work until the day one of them follows a flag
    // that also takes a list.
    if (refused.length > 0) argv.push('--disallowedTools', refused.join(','));
    const model = safeToken(req.model);
    if (model !== null) argv.push('--model', model);
    if (req.mcpConfig !== null) {
      argv.push('--mcp-config', req.mcpConfig);
      // And avise's own tools are allowed, at every trust level.
      //
      // Not a convenience. In headless mode nobody can answer a permission
      // prompt, so a tool that needs one is refused — and that includes MCP
      // tools under `plan` and `acceptEdits`. Without this line a launched
      // agent cannot call `register_agent`, so it never appears in the
      // ledger, avise cannot correlate it to the process it started, and
      // every feature built on that correlation — the roster, the pets, the
      // reaping — silently has nothing to work with. The symptom is an agent
      // that works fine and is invisible to the referee, which is the worst
      // of both worlds.
      //
      // Safe to allow unconditionally because of what these tools do: they
      // read and write avise's own ledger. None of them touches the
      // repository, runs a command or reaches the network. Declaring an
      // intent is the thing `--trust read` exists to permit.
      argv.push('--allowedTools', 'mcp__avise');
    }
    return {
      bin,
      argv,
      env: {
        AVISE_AGENT_NAME: req.agentName,
        AVISE_MANAGED: '1',
        // Agents paint their own progress animations when they think a human
        // is watching. Nobody is: avise reads this stream.
        CI: '1',
        TERM: 'dumb',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
      stdin: req.prompt,
      adapter: claudeAdapter,
    };
  },
};

const CODEX_SANDBOX: Record<Trust, string> = {
  read: 'read-only',
  edits: 'workspace-write',
  all: 'danger-full-access',
};

export const CODEX_RECIPE: Recipe = {
  id: 'codex',
  label: 'Codex',
  bins: ['codex'],
  reportsTurns: true,
  // Codex resumes by thread id, which it allocates rather than accepting, so
  // the first turn has to report one back before a second can continue it.
  resumable: true,
  fidelity: 'good: shell commands, patches and turn boundaries',
  plan(bin, req) {
    const argv: string[] = ['exec', '--json', '--skip-git-repo-check'];
    if (req.resume) argv.push('resume', req.sessionId);
    argv.push('--sandbox', CODEX_SANDBOX[req.trust]);
    if (req.trust === 'all') argv.push('--dangerously-bypass-approvals-and-sandbox');
    const model = safeToken(req.model);
    if (model !== null) argv.push('--model', model);
    argv.push('-');
    // The trailing `-` is Codex's "read the prompt from stdin". Without it
    // the command waits for a positional prompt that will never arrive and
    // the turn hangs with no output at all.
    return {
      bin,
      argv,
      env: {
        AVISE_AGENT_NAME: req.agentName,
        AVISE_MANAGED: '1',
        CI: '1',
        TERM: 'dumb',
        NO_COLOR: '1',
      },
      stdin: req.prompt,
      adapter: codexAdapter,
    };
  },
};

/**
 * Any other CLI, named by the user.
 *
 * It gets the prompt on stdin, its output shown verbatim, and no claim that
 * avise understands it. The turn ends when the process exits, which is the
 * only boundary observable from outside.
 */
export function customRecipe(command: string, args: readonly string[] = []): Recipe {
  return {
    id: 'custom',
    label: command,
    bins: [command],
    resumable: false,
    // No result event to wait for, so the exit is the turn boundary.
    reportsTurns: false,
    fidelity: 'plain: output verbatim, one turn per run',
    plan(bin, req) {
      return {
        bin,
        argv: [...args],
        env: { AVISE_AGENT_NAME: req.agentName, AVISE_MANAGED: '1', CI: '1', NO_COLOR: '1' },
        stdin: req.prompt,
        adapter: plainAdapter,
      };
    },
  };
}

export const RECIPES: readonly Recipe[] = Object.freeze([CLAUDE_RECIPE, CODEX_RECIPE]);

export function recipeById(id: string): Recipe | null {
  return RECIPES.find((r) => r.id === id) ?? null;
}

/**
 * Finds an executable on PATH, the way the OS would.
 *
 * `spawn` without a shell will not do PATHEXT resolution, so on Windows
 * `spawn('claude')` fails with ENOENT even though `claude` runs in every
 * terminal on the machine — the file is `claude.exe` or `claude.cmd`. Doing
 * the lookup here instead of setting `shell: true` is the difference between
 * passing argv as an array and handing a prompt to a command interpreter.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | null {
  // An explicit path is used as given, so `--cmd ./scripts/my-agent.mjs`
  // works without being on PATH.
  if (name.includes('/') || name.includes('\\')) {
    return existsSync(name) ? name : null;
  }

  const pathVar = env['PATH'] ?? env['Path'] ?? '';
  const dirs = pathVar.split(delimiter).filter((d) => d !== '');
  const exts =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e !== '')
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext.toLowerCase());
      if (existsSync(candidate)) return candidate;
      if (ext !== '') {
        const upper = join(dir, name + ext);
        if (existsSync(upper)) return upper;
      }
    }
  }
  return null;
}

export interface Available {
  readonly recipe: Recipe;
  readonly bin: string;
}

/** The recipes whose binary is actually installed here. */
export function availableRecipes(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Available[] {
  const out: Available[] = [];
  for (const recipe of RECIPES) {
    for (const name of recipe.bins) {
      const bin = findOnPath(name, env, platform);
      if (bin !== null) {
        out.push({ recipe, bin });
        break;
      }
    }
  }
  return out;
}

/**
 * How a resolved binary has to be launched.
 *
 * A `.cmd` or `.bat` file is not an executable image: `CreateProcess` refuses
 * it, so `spawn` fails with EINVAL unless it goes through the command
 * interpreter. npm installs its shims as `.cmd` on Windows, so this is the
 * common case there, not an edge one. Only fixed flags and validated tokens
 * ever reach `cmd.exe` — the prompt is on stdin — so there is nothing here
 * for its metacharacters to act on.
 */
/**
 * Split a `--cmd` string into a binary and its arguments.
 *
 * Tokenisation, not shell lexing, and the difference is the whole point. A
 * shell would interpret `&`, `|`, `;`, `$` and backticks; this splits on
 * whitespace, honours double quotes so a path can contain a space, and then
 * hands the tokens straight to `spawn` as an argv array. Nothing is
 * interpreted, so there is nothing to escape and nothing to escape *from*.
 *
 * It exists because of what people actually type. `--cmd "./my-agent.mjs"`
 * fails on every platform — a script is not an executable image, so
 * `CreateProcess` and `execve` both refuse it — and the error ("could not
 * start ./my-agent.mjs") points at the file rather than at the missing
 * interpreter. `--cmd "node ./my-agent.mjs"` is what works and what everyone
 * writes, so it has to be what avise accepts.
 */
export function splitCommand(command: string): { bin: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of command.trim()) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (current !== '') tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current !== '') tokens.push(current);
  return { bin: tokens[0] ?? '', args: tokens.slice(1) };
}

export function spawnShape(
  bin: string,
  argv: readonly string[],
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
  const isBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (!isBatch) return { command: bin, args: [...argv] };
  const comspec = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe';
  return { command: comspec, args: ['/d', '/s', '/c', bin, ...argv] };
}
