/**
 * Core vocabulary for avise. Pure types and frozen constant tables only —
 * no filesystem, network or database imports may ever appear in this package.
 */

/** The kinds of thing an agent can declare a scope over. Exactly seven. */
export const SCOPE_KINDS = [
  'file',
  'symbol',
  'interface',
  'route',
  'schema',
  'config',
  'dep',
] as const;

export type ScopeKind = (typeof SCOPE_KINDS)[number];

/** What an agent intends to do to a scope. Exactly six. */
export const OPERATIONS = [
  'READ',
  'MODIFY',
  'EXTEND',
  'REPLACE',
  'DELETE',
  'RENAME',
] as const;

export type Operation = (typeof OPERATIONS)[number];

/** A parsed, normalized scope declaration. */
export interface Scope {
  /** The original string the agent wrote, trimmed. */
  readonly raw: string;
  readonly kind: ScopeKind;
  /** The key as written, trimmed. */
  readonly key: string;
  /** Canonical `kind:key` used for all equality and index lookups. */
  readonly normKey: string;
  readonly operation: Operation;
}

export type Verdict = 'ok' | 'warn' | 'block';

/** The outcome of comparing two operations on the same scope. */
export interface MatrixResult {
  readonly verdict: Verdict;
  /** Stable machine-readable rule id, e.g. `mutation-vs-destructive`. */
  readonly rule: string;
  /** One sentence, written to be read by an LLM agent. */
  readonly reason: string;
}

export type ClaimStatus = 'held' | 'released' | 'expired';

export type IntentStatus = 'open' | 'blocked' | 'warned' | 'done' | 'abandoned';

/**
 * A scope currently (or very recently) spoken for by some agent.
 * Supplied to `evaluate` by the persistence layer; `core` never loads these.
 */
export interface HeldScope {
  readonly claimId?: string;
  readonly agentId: string;
  readonly agentName?: string;
  readonly intentId: string;
  readonly intentSummary?: string;
  readonly scope: Scope;
  readonly status: ClaimStatus;
  readonly grantedAt: number;
  readonly expiresAt: number;
}

/** A detected collision between an incoming scope and a held one. */
export interface Conflict {
  readonly verdict: Exclude<Verdict, 'ok'>;
  readonly rule: string;
  readonly reason: string;
  readonly normKey: string;
  readonly incoming: Scope;
  readonly holder: HeldScope;
  /** Set when the holder's lease had lapsed, which downgrades the verdict. */
  readonly leaseExpired: boolean;
}

export interface Evaluation {
  readonly verdict: Verdict;
  readonly conflicts: readonly Conflict[];
}

/**
 * Decides whether scope `a` contains or equals scope `b`.
 * v0.1 ships `nullResolver` (exact match only); tree-sitter containment is a
 * later milestone and must not change any of the signatures around it.
 */
export type ContainmentResolver = (a: Scope, b: Scope) => boolean;

export interface EvaluateOptions {
  /** Epoch ms used for lease-expiry checks. Defaults to `Date.now()`. */
  readonly now?: number;
  /** Scopes held by this agent are its own work and never conflict. */
  readonly selfAgentId?: string;
  readonly resolver?: ContainmentResolver;
  /**
   * Per-`normKey` verdict ceilings from `.avise/policy.toml` `[overrides]`.
   * A value of `warn` downgrades a `block` on that key; `ok` silences it.
   */
  readonly overrides?: Readonly<Record<string, Verdict>>;
}

export interface Decision {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly scopeKeys: readonly string[];
  readonly authorAgent: string | null;
  readonly supersedes: string | null;
  readonly createdAt: number;
}

/** The reserved `decisions.title` under which the mission record is stored. */
export const MISSION_TITLE = '__mission__';

export interface Mission {
  /** Why this work exists, one or two sentences. */
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly nonGoals: readonly string[];
  readonly setBy: string;
  readonly setAt: number;
  readonly id: string;
}
