/**
 * The audit vocabulary. Every state change in the ledger appends one of these.
 * The events table is append-only and is what later computes per-agent
 * compliance rates, so names here are a stable interface: add, never rename.
 */
export const EVENT_TYPES = [
  'agent.registered',
  'agent.token.issued',
  'intent.declared',
  'claim.granted',
  'claim.denied',
  'claim.released',
  'claim.expired',
  'conflict.detected',
  'conflict.resolved',
  'decision.added',
  'intent.done',
  'intent.status',
  'mission.set',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
