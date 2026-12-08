/**
 * `packages/dash`: a read-only visual view of an avise agent fleet.
 *
 * `page.ts` is deliberately absent from these exports. It is the browser
 * entry — it touches `document` on import — and is reached only by being
 * served as a module, never by a Node caller importing this package.
 */
export {
  ACTIVITY_MEANING,
  ACTIVITY_STATES,
  activityFrom,
  deriveActivity,
  deriveFleet,
  EXPIRY_GRACE_MS,
  IDLE_MS,
  normKeyOf,
  RECENT_CALL_MS,
  reduceFacts,
  WRAPPING_MS,
  type ActivityState,
  type AgentActivity,
  type DashEvent,
  type DeriveOptions,
  type DerivedClaim,
  type DerivedConflict,
  type DerivedIntent,
  type FleetSnapshot,
  type LedgerFacts,
} from './activity.js';

export {
  agentColor,
  agentHue,
  agentWash,
  leaseFraction,
  scopeDir,
  scopeKind,
  scopeLeaf,
} from './visual.js';

export {
  brief,
  buildAttention,
  type AttentionInput,
  type AttentionItem,
} from './attention.js';

export { EMPTY_STATE, PAGE_MODULES, renderPage, type PageOptions } from './view.js';

export {
  createDashHandler,
  listenDash,
  type DashArbitration,
  type DashGap,
  type DashHandle,
  type DashRead,
  type DashServerOptions,
  type DashSource,
  type DashTimelineEntry,
  type ListenOptions,
} from './serve.js';

export {
  eightAgents,
  emptyLedger,
  FIXTURE_NOW,
  FIXTURES,
  oneConflict,
  twoAgentsThreeClaims,
} from './fixtures.js';
