# @avise/cli

Command-line interface for avise: coordination for parallel AI coding agents.

The command-line entry point to [avise](https://github.com/vivedly-labs/avise).

```bash
npm install -g @avise/cli
avise --help
```

Agents declare what they are about to change before they change it. Colliding
plans are blocked pre-write rather than discovered at merge.

Every verdict is recorded in an append-only event log, and `avise replay` and
`avise blame` read it back — so a verdict can be audited rather than trusted.
See [docs/audit.md](https://github.com/vivedly-labs/avise/blob/main/docs/audit.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
