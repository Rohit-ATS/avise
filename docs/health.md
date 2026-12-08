# Is avise working?

`avise doctor` answers a different question than the one you probably have. It
says whether avise is **installed**: the ledger opens, the agent configs point
at it, the hooks are wired, the policy parses. Every one of those checks passes
on a repository where no agent has declared an intent in a week and everybody
writes whatever they like.

That is how a tool like this one actually fails. Nobody uninstalls it. They
stop calling it, the install check keeps reporting green, and the first sign
anything was wrong is two agents landing on the same file.

```bash
avise health          # six numbers, each with its healthy range
avise health --json   # the same report, for scripting
```

Six numbers out of the local ledger, each with the range it should sit in and
one sentence on what to do when it does not. Exit code is always 0: health is
a report, not a test. A CI job that wants to fail on a number picks its own
threshold out of `--json`.

---

## It does not leave your machine

No network. No telemetry. Nothing phoned home, on this command or any other.
`avise health` opens the ledger file, reads the `events` table, and prints.
With the network unplugged it behaves identically.

The maintainers see your health page only if **you** paste it, and that is a
deliberate design and not a politeness: the page can contain **file paths,
scope keys and intent summaries** out of your repository. Read it before you
share it. Nothing in avise will ever share it for you.

Reading it also records nothing. `health` is typed against `ReadOnlyLedger`,
the subset of the ledger surface that provably appends nothing — the live-state
reads like `status()` reap lapsed leases and append `claim.expired` as they go,
and a command whose job is to report on the log must not add to the log it is
reporting on. Running `avise health` twice leaves the event log byte-identical.

## The window

The last **7 days**, ending at the moment you ran it. Both bounds are printed
at the top of the page and carried in `--json`, so a report pasted into an
issue can still be read a month later.

Seven and not one: two agents can legitimately go a day without colliding, and
a window short enough to be quiet is a window that reports noise.

---

## The six numbers

Every one is derived from the event log and nothing else. The thresholds live
in `packages/core/src/health.ts` as named constants with the argument for each
written above it, so you can disagree with one by name.

### declares per write

`intent.declared` ÷ observed writes (`write.allowed` + `write.blocked` +
`write.override`).

**Healthy: 0.05–1.00.** A declaration covers a batch of writes, so this number
belongs below 1 — an agent that declares `file:src/pay.ts=MODIFY` and then
edits that file eleven times is behaving exactly as intended. The floor is one
declaration per twenty writes, the point past which a single declaration can no
longer plausibly cover what followed it.

**Near zero is the finding this whole command exists for**, and the page says
what it means: **the likely bug is `AVISE.md`, not the referee.** An agent that
never declares was never told to in a way it acted on. Re-read what `AVISE.md`
asks for before the first edit, and check that `CLAUDE.md` or `AGENTS.md`
actually points at it. "The agents are undisciplined" is the one diagnosis that
leads nowhere.

Above 1.00 is the opposite failure: agents declaring work they never do. That
is not harmless — every declaration takes leases that refuse everybody else.

Reported as **not measured** when no write has been checked at all, which is
the ordinary state of an advisory install. Zero declares out of zero writes is
not non-adoption.

### block override rate

`write.override` (skips only) ÷ (`write.override` + `write.blocked`), the same
definition `avise doctor` uses, over the window.

**Healthy: 0–20%.** Above that the page says plainly that **the matrix is
wrong, not the people**: avise is refusing writes it should allow, agents are
routing around it, and the step after routing around it is switching
enforcement off. The remedies are to widen `[paths]` in `.avise/policy.toml` or
to file the refusal as a matrix bug — never to remove the hooks.

A `[paths]` exemption is **not** counted in the numerator. It is a decision you
already made and wrote down, and counting it would park any repository that
honestly exempts its lockfiles permanently in the red.

### active agents (7d)

Distinct non-system actors with any event in the window. `human` and `system`
are not agents.

**Healthy: 1 or more** — and compare it against how many agents you are
actually running. Zero, in a log that has events in it, means agents are
running without calling avise: check the MCP entry with `avise doctor`, and
check that it points at *this* ledger.

### claims expired unreleased

`claim.expired` ÷ (`claim.expired` + `claim.released`).

**Healthy: 0–10% of ended leases.** Expiry is not a failure in itself — it is
what stops a crashed agent wedging the repository, and it is meant to fire. But
a lease that lapses was held, and therefore refused everybody else, for every
minute between the work finishing and the timer going off. Mostly-lapsing
leases mean agents are crashing or not calling `announce_done`; the fixes are
to say so in `AVISE.md` and to shorten `lease_seconds` if your work is shorter
than the lease.

### conflicts detected/resolved

`conflict.detected` and `conflict.resolved` counted in the window, and the
**outstanding backlog** computed over the whole log — a block detected eight
days ago and never ruled on is still owed a human.

**Healthy: 0 outstanding.** Conflicts do not clear themselves: `avise status`
lists them, `avise arbitrate <id> --allow | --deny` closes one.

No conflicts at all reads as not measured, with a warning attached: on a
repository with agents working in parallel, zero collisions is either genuine
separation of work or nobody declaring. Read the declares-per-write line before
believing it.

### near-miss warnings acted on

Of the `conflict.detected` events with verdict `warn` in the window, those
where the warned agent **did not afterwards hold a claim on the warned key**.

**Healthy: 50%–100%.** A `warn` is advisory by design — the agent is told about
an overlap and allowed to proceed — and that only works while the warnings are
mostly right. Once most are ignored they are noise, and noise does not stay
neutral: it trains every agent here to ignore the next one, including the one
that mattered. Half is deliberately lenient, because a warning an agent
knowingly proceeds past can be the correct outcome.

"Acted on" is defined as narrowly as the log allows, and the definition is
stated rather than implied: **backing off is the only evidence of action an
event log contains.** avise never sees an agent's reasoning, so a warning read
and knowingly proceeded past is indistinguishable here from one ignored.

---

## What these numbers cannot see

As much a part of the contract as what they can.

- **Writes that never passed a hook.** In advisory mode avise sees no writes at
  all, which is why declares-per-write reads *not measured* rather than
  catastrophic. An agent editing files outside the hooked tools is invisible
  the same way.
- **Agents that never registered.** An agent that never calls `register_agent`
  contributes no events and so is not in the active count. The honest reading
  of a low agent count is "avise was not called", not "nobody was working".
- **A ledger restored from a backup, or one with holes.** The numbers are
  computed over the rows that are present. `avise replay` is the command that
  reports missing sequences and clock reversals; `health` aggregates and does
  not flag them. If a number surprises you, read `avise replay` before
  believing the aggregate.
- **Whether the work was any good.** Every number here is about coordination.
  None of them says a change was correct.
- **Another machine's ledger.** `avise health` has no `--relay`, and refuses
  one rather than guess: pointed at a relay it would either report on a local
  file that relay mode is specifically not supposed to have, or report a
  fleet's numbers as this machine's. Run it where the ledger is, or use
  `avise dash --relay <url> --token <tok>` for the cross-machine view.

## How it relates to the other commands

| command | question it answers |
|---|---|
| `avise doctor` | Is avise **installed** and configured correctly? |
| `avise health` | Is it **being used**, and are its verdicts being accepted? |
| `avise status` | What is happening **right now**? |
| `avise replay` | What happened, **in order**, and where does the log have holes? |
| `avise dash` | The same facts as a page, with the fleet and a scrub bar. |

## `--json`

```bash
avise health --json
```

The whole report, including each metric's `healthy` range and its `advice`, so
a consumer can decide "out of range" without re-deriving our thresholds. It
carries `schemaVersion` (bumped when a field's meaning changes), `now`, and the
window bounds.

An unmeasured metric serialises with `"value": null` and
`"status": "unmeasured"` — never `0`. The three statuses are `ok`,
`attention` and `unmeasured`, and `unmeasured` is not a third shade of ok: it
means the denominator was zero, and reporting that as a clean zero would be the
most flattering possible lie about a repository nobody is coordinating in.

`kind` says what `value` means: `share` is a proportion in 0..1, `count` is a
whole number, and `rate` is per-something and **not** bounded by 1 — two
declarations per write is `2`, and clamping it would hide the churn the number
exists to show.

---

## See also

- [`docs/enforcement.md`](enforcement.md) — the hooks that produce the write
  events, and the guard's exit codes
- [`docs/audit.md`](audit.md) — what the event log holds, and what it does not
- [`docs/decisions.md`](decisions.md) — why the log is shaped this way
