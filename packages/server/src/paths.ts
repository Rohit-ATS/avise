import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Walks up looking for a `.git` entry. Used in preference to shelling out, so
 * the server starts with no subprocess on the happy path.
 */
export function findGitRoot(from: string = process.cwd()): string | null {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Falls back to git itself, which handles worktrees and `.git` files. */
export function gitRootViaGit(from: string = process.cwd()): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: from,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const root = out.trim();
    return root === '' ? null : root;
  } catch {
    return null;
  }
}

export interface ResolvedPaths {
  /** The repository root, or cwd when we are not in a repo. */
  repoRoot: string;
  /** `<repoRoot>/.avise`. */
  aviseDir: string;
  /** The ledger database file. */
  dbPath: string;
  /** Where the db path came from, for `avise doctor`. */
  dbSource: 'flag' | 'env' | 'git-root' | 'cwd';
}

/**
 * Ledger path resolution, in the documented order:
 * `--db` flag, then `$AVISE_DB`, then `<git-root>/.avise/ledger.db`.
 *
 * In a git worktree, `git rev-parse --show-toplevel` gives the worktree root,
 * so two worktrees get two ledgers by default — which is wrong for avise's
 * whole purpose. `--db` or `$AVISE_DB` is how two worktrees share one ledger,
 * and `avise init` writes that into each agent's MCP config.
 */
export function resolvePaths(
  opts: { db?: string; cwd?: string; env?: Record<string, string | undefined> } = {},
): ResolvedPaths {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const repoRoot = findGitRoot(cwd) ?? gitRootViaGit(cwd) ?? cwd;

  const flag = opts.db?.trim();
  const fromEnv = env['AVISE_DB']?.trim();

  let dbPath: string;
  let dbSource: ResolvedPaths['dbSource'];
  if (flag) {
    dbPath = isAbsolute(flag) ? flag : resolve(cwd, flag);
    dbSource = 'flag';
  } else if (fromEnv) {
    dbPath = isAbsolute(fromEnv) ? fromEnv : resolve(cwd, fromEnv);
    dbSource = 'env';
  } else {
    dbPath = join(repoRoot, '.avise', 'ledger.db');
    dbSource = findGitRoot(cwd) === null ? 'cwd' : 'git-root';
  }

  return { repoRoot, aviseDir: join(repoRoot, '.avise'), dbPath, dbSource };
}

/** Creates the ledger's directory if it is missing. */
export function ensureDbDir(dbPath: string): void {
  if (dbPath === ':memory:') return;
  mkdirSync(dirname(dbPath), { recursive: true });
}
