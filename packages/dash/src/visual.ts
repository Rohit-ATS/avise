/**
 * The marks: what colour an agent is, how full its lease is, and how a scope
 * key is labelled.
 *
 * Pure, and importing nothing, for the reasons in `activity.ts`: the view must
 * not sit in the referee's path, and a module with no imports compiles to
 * browser-valid ESM, so the page runs this code rather than a second copy.
 *
 * **What used to be here.** This file was `rooms.ts`, and it drew the repo's
 * top-level directories as rooms with agents standing in them. It was dropped
 * after the scale test in `fixtures.ts`, under a rule agreed before the test
 * was run. The short version: at two agents and three claims the office is one
 * room, because in a monorepo every path's first segment is `packages`. The
 * long version, with the numbers, is in the README. What survived is this —
 * colour, lease geometry, labels — because none of it was ever about rooms.
 */

// -------------------------------------------------------------------- colours

/**
 * A stable colour per agent.
 *
 * Deterministic from the agent id, so the same agent is the same colour on
 * every reload, in every panel, and on two people's screens — which matters
 * the moment anyone says "the blue one is stuck". Nothing is stored and no
 * assignment order is involved, so an agent that registers later does not
 * recolour the ones before it.
 *
 * `avise status` prints no colour today. When it grows one it should call this
 * rather than invent a second mapping, which is why the hue is exported apart
 * from the CSS string.
 *
 * The hue is folded through the golden angle after hashing, so two ids that
 * hash near each other still land far apart on the wheel. Saturation and
 * lightness are fixed, and fixed for every agent, so that brightness never
 * accidentally encodes importance.
 */
export function agentHue(agentId: string): number {
  let hash = 2166136261;
  const text = agentId ?? '';
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.round((((hash >>> 0) % 997) * 137.508) % 360);
}

export function agentColor(agentId: string): string {
  return `hsl(${agentHue(agentId)} 62% 58%)`;
}

/** The same colour, dimmed, for a fill behind text. */
export function agentWash(agentId: string): string {
  return `hsl(${agentHue(agentId)} 42% 14%)`;
}

// --------------------------------------------------------------------- leases

/**
 * How full a lease is: 1 at the moment of granting, 0 at expiry.
 *
 * The countdown ring is drawn from this. Clamped at both ends — past expiry it
 * is 0 rather than negative, because a ring that kept unwinding would suggest
 * the claim is getting more expired, when the only thing a reader needs is
 * that it has run out.
 *
 * A claim whose grant event carried no `expiresAt` returns null, and the view
 * draws no ring rather than a full one. An invented full ring on an unknown
 * lease is the most misleading mark this overlay could make: it would say
 * "freshly claimed, plenty of time" about a claim whose length nobody
 * recorded.
 */
export function leaseFraction(
  claim: { readonly grantedAt: number; readonly expiresAt: number | null },
  now: number,
): number | null {
  if (claim.expiresAt === null) return null;
  const span = claim.expiresAt - claim.grantedAt;
  if (span <= 0) return 0;
  const left = claim.expiresAt - now;
  if (left <= 0) return 0;
  if (left >= span) return 1;
  return left / span;
}

// --------------------------------------------------------------------- labels

/** The `kind` of a `kind:key` scope, or null if it has none. */
export function scopeKind(normKey: string): string | null {
  const colon = (normKey ?? '').indexOf(':');
  if (colon <= 0) return null;
  return normKey.slice(0, colon);
}

/**
 * A short label for a scope key: the last path or dotted segment.
 *
 * Shortening is for the inline label only. The full key is always available —
 * it is the `title` on the element and the heading of anything in the
 * attention queue — because `pay.ts` in two packages is two different files,
 * and a view that only ever showed the leaf would make them look like one.
 */
export function scopeLeaf(normKey: string): string {
  const colon = (normKey ?? '').indexOf(':');
  const key = colon < 0 ? (normKey ?? '') : normKey.slice(colon + 1);
  const slash = key.lastIndexOf('/');
  const tail = slash < 0 ? key : key.slice(slash + 1);
  return tail === '' ? (normKey ?? '') : tail;
}

/** The path a scope key sits in, for the dimmed prefix before the leaf. */
export function scopeDir(normKey: string): string {
  const colon = (normKey ?? '').indexOf(':');
  const key = colon < 0 ? (normKey ?? '') : normKey.slice(colon + 1);
  const slash = key.lastIndexOf('/');
  return slash < 0 ? '' : key.slice(0, slash + 1);
}
