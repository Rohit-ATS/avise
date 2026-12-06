import type {
  ClaimStatus,
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Operation,
  Scope,
  ScopeKind,
} from '@avise/core';

export interface Agent {
  id: string;
  name: string;
  model: string | null;
  worktreePath: string | null;
  registeredAt: number;
  lastSeenAt: number;
}

export interface Intent {
  id: string;
  agentId: string;
  task: string | null;
  summary: string;
  status: IntentStatus;
  createdAt: number;
  updatedAt: number;
  scopes: Scope[];
}

export interface ClaimRow {
  id: string;
  agentId: string;
  intentId: string;
  raw: string;
  kind: ScopeKind;
  key: string;
  normKey: string;
  operation: Operation;
  status: ClaimStatus;
  grantedAt: number;
  expiresAt: number;
  releasedAt: number | null;
}

export interface DeniedClaim {
  scope: string;
  holder: string;
  holderAgentId: string;
  expiresAt: number;
}

export interface GrantResult {
  claimed: ClaimRow[];
  denied: DeniedClaim[];
}

export interface ConflictRow {
  id: string;
  normKey: string;
  verdict: 'warn' | 'block';
  rule: string;
  reason: string;
  incomingAgentId: string;
  incomingIntentId: string | null;
  incomingRaw: string;
  incomingOperation: Operation;
  holderAgentId: string;
  holderIntentId: string | null;
  holderRaw: string;
  holderOperation: Operation;
  detectedAt: number;
  resolvedAt: number | null;
  resolution: string | null;
  resolvedBy: string | null;
}

export interface EventRow {
  seq: number;
  at: number;
  actor: string;
  type: string;
  payload: unknown;
}

export interface LedgerStatus {
  agents: Array<Agent & { heldScopes: number; openIntents: number }>;
  openIntents: Intent[];
  heldScopes: HeldScope[];
  openConflicts: ConflictRow[];
  /** Held scopes whose lease lapses within the next 5 minutes. */
  expiringSoon: HeldScope[];
  mission: Mission | null;
  now: number;
}

export type { Conflict, Decision, HeldScope, Mission, Scope };
