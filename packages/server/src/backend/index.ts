import { LocalBackend } from './local.js';
import type { BackendConfig, LedgerBackend } from './types.js';

export { LocalBackend } from './local.js';
export type { BackendConfig, LedgerBackend } from './types.js';

/**
 * Builds the backend named by `config`.
 *
 * The only kind in v0.1 is `local`, which `--db <path>` selects. The switch is
 * exhaustive, so adding a remote kind to `BackendConfig` makes the compiler
 * point here rather than failing at runtime.
 */
export function createBackend(config: BackendConfig): LedgerBackend {
  if (config.kind === 'local') return LocalBackend.open(config.dbPath);

  // Unreachable while `local` is the only kind, and kept for a config that
  // reached here from outside TypeScript — a policy file, say.
  const kind = (config as { kind?: unknown }).kind;
  throw new Error(
    `avise: unknown ledger backend kind ${JSON.stringify(kind)}. ` +
      'Pass --db <path> to use the local SQLite ledger.',
  );
}
