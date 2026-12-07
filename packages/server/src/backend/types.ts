import type {
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Scope,
} from '@avise/core';
import type { Agent, GrantResult, Intent } from '@avise/ledger';

/**
 * The seam between the avise tools and whatever stores the ledger.
 *
 * This is a consumer-defined interface: it covers exactly the surface
 * `AviseTools` already calls and nothing more, so the tools can be driven by a
 * local SQLite ledger today and by a remote one later without touching a line
 * of tool logic.
 *
 * `LocalBackend` is the only implementation in v0.1. A `RemoteBackend` for
 * cross-machine team mode is a later milestone and is deliberately absent.
 *
 * Note on imports: the row shapes come from `@avise/ledger` as **type-only**
 * imports, which `verbatimModuleSyntax` erases, so nothing here pulls the
 * ledger — or SQLite — in at runtime. They are the domain's row shapes, which
 * every backend speaks, not an implementation detail of one. `@avise/ledger`
 * does not import the server, so there is no cycle in either direction.
 */
export interface LedgerBackend {
  // --- agents
  registerAgent(input: { name: string; model?: string; worktreePath?: string }): Agent;
  touchAgent(agentId: string): void;
  getAgent(agentId: string): Agent | null;

  // --- credentials
  //
  // Hashes only. A backend never sees a plaintext token except as an argument
  // it hashes away, and never generates one: that is auth.ts's job.
  setAgentTokenHash(agentId: string, tokenSha256: string): void;
  agentIdForTokenHash(tokenSha256: string): string | null;
  hasAgentToken(agentId: string): boolean;
  setServerSecretHash(name: string, secretSha256: string): void;
  serverSecretHash(name: string): string | null;

  // --- intents
  createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Intent;
  setIntentStatus(intentId: string, status: IntentStatus): void;
  getIntent(intentId: string): Intent | null;
  pendingIntentsFor(normKey: string): Intent[];

  // --- claims
  grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): GrantResult;
  releaseClaims(intentId: string): string[];

  // --- reads that bear on a verdict
  activeScopes(opts?: { excludeAgentId?: string; now?: number }): HeldScope[];
  scopeHolders(normKey: string, now?: number): HeldScope[];

  // --- conflicts
  recordConflict(
    conflict: Conflict,
    incomingAgentId: string,
    incomingIntentId: string | null,
  ): string;

  // --- decisions
  decisionsFor(normKeys: readonly string[]): Decision[];
  addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Decision;

  // --- mission
  setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Decision;
  getMission(): Mission | null;

  // --- audit
  appendEvent(actor: string, type: string, payload: unknown): number;

  close(): void;
}

/**
 * Which backend to build. `--db <path>` yields `local`; the shape is a tagged
 * union so adding `{ kind: 'remote'; url: string }` later is additive.
 */
export type BackendConfig = { kind: 'local'; dbPath: string };
