## What this changes

<!-- One paragraph. What was wrong or missing, and what this does about it. -->

Fixes #

## How it was verified

<!-- Commands you ran and what they printed. "CI is green" is not enough on its
     own for anything touching the referee or the ledger. -->

- [ ] `npm test` passes locally
- [ ] New or changed behaviour has a test that fails without this change

## Checklist

- [ ] `packages/core` still has no filesystem, network, or database import
- [ ] No new runtime dependency (allowed: `better-sqlite3`, `@modelcontextprotocol/sdk`)
- [ ] No new MCP tool, scope kind, operation or contract shape beyond the documented 8 / 9 / 6 / 5
- [ ] A design decision this makes is recorded in `docs/decisions.md`
- [ ] No verdict depends on mission text
