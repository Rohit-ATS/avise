# @avise/core

The avise conflict referee: a deterministic scope-overlap matrix. No I/O, no model call.

The decision layer of [avise](https://github.com/vivedly-labs/avise).

Given two declared scopes and two intended operations, it returns `allow`,
`warn` or `block` from a 6x6 lookup table. There is no model call, no network
request and no database: the verdict is a pure function, which is what makes it
fast, auditable and benchmarkable.

This package is deliberately pure. It imports nothing from the filesystem, the
network or a database, and CI fails if that changes.

When the referee is uncertain it returns `warn`, never `block`. Under-blocking
is a design choice: a coordination layer that deadlocks is worse than one that
occasionally lets a collision through.

## License

Apache-2.0. See [LICENSE](LICENSE).
