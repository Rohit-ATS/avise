import type {
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Scope,
} from '@avise/core';
import type { Agent, EventRow, GrantResult, Intent } from '@avise/ledger';

/**
 * The seam between the avise tools and whatever stores the ledger.
 *
 * This is a consumer-defined interface: it covers exactly the surface
 * `AviseTools` already calls and nothing more, so the tools can be driven by a
 * local SQLite ledger or by a remote relay without touching a line of tool
 * logic. `backend/local.ts` and `backend/remote.ts` are the two
 * implementations, and the shared suite in `tools.shared.ts` holds them to
 * byte-identical verdicts.
 *
 * **Why every method returns a promise.** The first version of this interface
 * was synchronous, which admitted exactly one implementation: a backend that
 * reaches a relay over the network returns a promise or it returns nothing.
 * The alternatives were worse. Blocking on the request serialises every agent
 * behind every round trip. Returning `T | Promise<T>` compiles for a caller
 * who forgets to await — it works against SQLite and breaks against the
 * relay, which is the failure a compiler should be catching rather than a
 * reviewer. So: promises everywhere, and `LocalBackend` resolves them
 * immediately. One consequence, accepted: a raw `Ledger` no longer satisfies
 * this interface structurally, so callers wrap it in `LocalBackend`, which is
 * what `LocalBackend` is for.
 *
 * Note on imports: the row shapes come from `@avise/ledger` as **type-only**
 * imports, which `verbatimModuleSyntax` erases, so nothing here pulls the
 * ledger — or SQLite — in at runtime. They are the domain's row shapes, which
 * every backend speaks, not an implementation detail of one. `@avise/ledger`
 * does not import the server, so there is no cycle in either direction.
 */
export interface LedgerBackend {
  /**
   * The authoritative clock for this backend, in epoch ms.
   *
   * Every verdict, duration and lease-expiry check in one tool call reads a
   * single instant from here, rather than calling `Date.now()` at each site.
   * For `LocalBackend` that is `Date.now()` and the change is cosmetic. For
   * `RemoteBackend` it is the relay's clock, and it is the whole point: the
   * lease rows were stamped by the relay, so a client that timed them by its
   * own clock would disagree with the relay about whether a lease had expired
   * — and two machines with skewed clocks would disagree with each other.
   * There is one clock, and it belongs to whoever holds the ledger.
   */
  now(): Promise<number>;

  // --- agents
  registerAgent(input: {
    name: string;
    model?: string;
    worktreePath?: string;
  }): Promise<Agent>;
  touchAgent(agentId: string): Promise<void>;
  getAgent(agentId: string): Promise<Agent | null>;

  /**
   * Issues this agent's bearer token and returns the plaintext, once.
   *
   * Generation lives behind the seam rather than in the tools because the two
   * backends must do it in different places. `LocalBackend` generates and
   * hashes in-process. `RemoteBackend` has the relay generate and hash, and
   * returns what the relay sends back: the plaintext crosses the authenticated
   * boundary exactly once, as the `register_agent` response already does, and
   * no token hash is ever a wire argument. That last property is what keeps
   * `setAgentTokenHash` off the relay's RPC surface — see `backend/wire.ts`.
   *
   * Only the hash is persisted, by either backend. A relay refuses to issue a
   * second credential for an agent that already has one, so a token cannot be
   * rebound; an agent that loses its token registers again, which the ledger
   * answers with a new agent row and a new id.
   */
  issueAgentToken(agentId: string): Promise<string>;

  // --- credentials
  //
  // Hashes only. A backend never sees a plaintext token except as an argument
  // it hashes away: that is auth.ts's job, and these are auth.ts's store.
  //
  // These four are relay-local by definition. `checkAuth` and
  // `establishJoinToken` call them in the process that holds the ledger, and
  // `backend/wire.ts` marks every one of them as never exposed over HTTP:
  // `setAgentTokenHash(someoneElse, sha256(myToken))` from a client would make
  // a valid credential resolve to another agent, which is precisely the
  // property `auth.ts` exists to guarantee against. `RemoteBackend` therefore
  // refuses them rather than inventing a wire call.
  setAgentTokenHash(agentId: string, tokenSha256: string): Promise<void>;
  agentIdForTokenHash(tokenSha256: string): Promise<string | null>;
  hasAgentToken(agentId: string): Promise<boolean>;
  setServerSecretHash(name: string, secretSha256: string): Promise<void>;
  serverSecretHash(name: string): Promise<string | null>;

  // --- intents
  createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Promise<Intent>;
  setIntentStatus(intentId: string, status: IntentStatus): Promise<void>;
  getIntent(intentId: string): Promise<Intent | null>;
  pendingIntentsFor(normKey: string): Promise<Intent[]>;

  // --- claims
  grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): Promise<GrantResult>;
  releaseClaims(intentId: string): Promise<string[]>;

  // --- reads that bear on a verdict
  //
  // `now` is passed by the tools and honoured by a local backend. A remote one
  // MUST drop it and let the relay stamp its own clock; see `now()` above.
  activeScopes(opts?: { excludeAgentId?: string; now?: number }): Promise<HeldScope[]>;
  scopeHolders(normKey: string, now?: number): Promise<HeldScope[]>;

  /**
   * The append-only audit log, in sequence order, from `sinceSeq` exclusive.
   *
   * No tool calls this. It is here for the things that *show* the ledger
   * rather than coordinate through it — `avise dash`, and anything after it.
   *
   * Those could have used `ReadOnlyLedger` instead, and that is exactly the
   * trap this closes: `ReadOnlyLedger` is a `Ledger`, and a `Ledger` is a
   * SQLite file on this machine. A fleet view typed against it would work
   * beautifully for one person and be structurally incapable of showing a
   * team, which is the one case worth having a fleet view for. Behind the
   * seam, the cross-machine view costs nothing extra.
   *
   * Why this is the ONLY read added, when a view also wants held scopes, open
   * conflicts and blocked intents: all three are derivable from the log, and
   * deriving them is `packages/dash`'s whole design. Three more wire methods
   * for data the log already carries would be three more chances for the
   * local and remote paths to disagree.
   *
   * Conflict *resolution* is deliberately absent. Arbitration is a human
   * write, and who may perform one over a relay is a real authorization
   * question — `actsAs` has no rule for "a person, not an agent" — not a
   * missing method. Until that is answered, a relay-backed dash shows the
   * `avise arbitrate` command rather than offering a button that cannot work.
   *
   * `sinceSeq` is a sequence, never a timestamp: sequences are assigned by
   * whoever holds the ledger and cannot run backwards, which is what makes
   * this a safe cursor for a poll across machines.
   */
  events(sinceSeq?: number): Promise<EventRow[]>;

  // --- conflicts
  recordConflict(
    conflict: Conflict,
    incomingAgentId: string,
    incomingIntentId: string | null,
  ): Promise<string>;

  // --- decisions
  decisionsFor(normKeys: readonly string[]): Promise<Decision[]>;
  addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Promise<Decision>;

  // --- mission
  setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Promise<Decision>;
  getMission(): Promise<Mission | null>;

  // --- audit
  appendEvent(actor: string, type: string, payload: unknown): Promise<number>;

  close(): Promise<void>;
}

/**
 * Which backend to build.
 *
 * `--db <path>` yields `local`; `--relay <url> --token <tok>` yields `remote`.
 * The tagged union keeps `createBackend`'s switch exhaustive, so a third kind
 * makes the compiler point at every place that has to learn about it.
 */
export type BackendConfig =
  | { kind: 'local'; dbPath: string }
  | {
      kind: 'remote';
      /** The relay's base URL, e.g. `http://relay.internal:7391`. */
      url: string;
      /**
       * The relay's join token. Enrolment presents this; the per-agent token
       * that `issueAgentToken` returns is adopted for every later call.
       */
      token: string;
    };
