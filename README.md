# avise

**Agents declare what they're about to change, before they change it.**
Colliding plans get blocked pre-write, not discovered at merge.

A coordination layer for parallel coding agents. Works with any MCP agent —
Claude Code, Codex, Cursor — and sits under orchestrators like Orca rather
than replacing them.

**Status:** pre-alpha. Establishing the CooperBench baseline.

## Why
Isolation (git worktrees) is solved. Coordination is not. Published results
show roughly a 30% drop in success when coding agents work together versus
alone, despite each agent reporting success individually.

## Benchmark
Measured against unmodified upstream CooperBench. Subset selection and raw
results live in `bench/`. The benchmark is never vendored or modified.
