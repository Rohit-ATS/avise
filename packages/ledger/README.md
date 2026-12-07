# @avise/ledger

SQLite-backed append-only event store and advisory lease table for avise.

The persistence layer of [avise](https://github.com/vivedly-labs/avise).

Stores declared scopes, advisory leases and an append-only `events` table. The
event log is never updated or deleted in place, so the history of who declared
what, and what the referee said, stays reconstructible.

Leases are advisory and they expire. Nothing here can permanently block an
agent, or the repository, on a process that died.

## License

Apache-2.0. See [LICENSE](LICENSE).
