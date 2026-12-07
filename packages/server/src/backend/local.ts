import type {
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Scope,
} from '@avise/core';
import { openLedger, type Agent, type GrantResult, type Intent, type Ledger } from '@avise/ledger';
import type { LedgerBackend } from './types.js';

/**
 * The local backend: a `LedgerBackend` backed by the SQLite ledger in this
 * repository.
 *
 * This is the only file in `packages/server` that imports `@avise/ledger` as a
 * value. Everything else — the tools, the MCP wiring, the transports — depends
 * on the `LedgerBackend` interface alone.
 *
 * Every method delegates without adding behaviour. A backend that interprets
 * calls differently from the ledger would be a behaviour change dressed up as
 * an abstraction.
 */
export class LocalBackend implements LedgerBackend {
  /** The underlying ledger. Exposed for `avise doctor` and tests, not for tools. */
  readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Opens the SQLite ledger at `dbPath`. `:memory:` is accepted. */
  static open(dbPath: string): LocalBackend {
    return new LocalBackend(openLedger(dbPath));
  }

  // --- agents

  registerAgent(input: { name: string; model?: string; worktreePath?: string }): Agent {
    return this.ledger.registerAgent(input);
  }

  touchAgent(agentId: string): void {
    this.ledger.touchAgent(agentId);
  }

  getAgent(agentId: string): Agent | null {
    return this.ledger.getAgent(agentId);
  }

  // --- credentials

  setAgentTokenHash(agentId: string, tokenSha256: string): void {
    this.ledger.setAgentTokenHash(agentId, tokenSha256);
  }

  agentIdForTokenHash(tokenSha256: string): string | null {
    return this.ledger.agentIdForTokenHash(tokenSha256);
  }

  hasAgentToken(agentId: string): boolean {
    return this.ledger.hasAgentToken(agentId);
  }

  setServerSecretHash(name: string, secretSha256: string): void {
    this.ledger.setServerSecretHash(name, secretSha256);
  }

  serverSecretHash(name: string): string | null {
    return this.ledger.serverSecretHash(name);
  }

  // --- intents

  createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Intent {
    return this.ledger.createIntent(input);
  }

  setIntentStatus(intentId: string, status: IntentStatus): void {
    this.ledger.setIntentStatus(intentId, status);
  }

  getIntent(intentId: string): Intent | null {
    return this.ledger.getIntent(intentId);
  }

  pendingIntentsFor(normKey: string): Intent[] {
    return this.ledger.pendingIntentsFor(normKey);
  }

  // --- claims

  grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): GrantResult {
    return this.ledger.grantClaims(input);
  }

  releaseClaims(intentId: string): string[] {
    return this.ledger.releaseClaims(intentId);
  }

  // --- reads that bear on a verdict

  activeScopes(opts?: { excludeAgentId?: string; now?: number }): HeldScope[] {
    return this.ledger.activeScopes(opts);
  }

  scopeHolders(normKey: string, now?: number): HeldScope[] {
    return this.ledger.scopeHolders(normKey, now);
  }

  // --- conflicts

  recordConflict(
    conflict: Conflict,
    incomingAgentId: string,
    incomingIntentId: string | null,
  ): string {
    return this.ledger.recordConflict(conflict, incomingAgentId, incomingIntentId);
  }

  // --- decisions

  decisionsFor(normKeys: readonly string[]): Decision[] {
    return this.ledger.decisionsFor(normKeys);
  }

  addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Decision {
    return this.ledger.addDecision(input);
  }

  // --- mission

  setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Decision {
    return this.ledger.setMission(input);
  }

  getMission(): Mission | null {
    return this.ledger.getMission();
  }

  // --- audit

  appendEvent(actor: string, type: string, payload: unknown): number {
    return this.ledger.appendEvent(actor, type, payload);
  }

  close(): void {
    this.ledger.close();
  }
}
