# avise

Command-line interface for avise: coordination for parallel AI coding agents.

The command-line entry point to [avise](https://github.com/vivedly-labs/avise).

```bash
npm install -g --allow-scripts=better-sqlite3 @avise/cli
avise --help
```

## Why that flag

**On npm 12 you need it, and without it avise installs but cannot run.**

npm 12 blocks dependency install scripts by default. avise stores its ledger in
SQLite through `better-sqlite3`, a native module whose install script is what
produces the binding — so when the script is blocked the install still reports
success, and then every command that opens the ledger fails with
`Could not locate the bindings file`. `avise init` is the first thing you would
run and the first thing to die.

npm says so during the install, in a warning that is easy to scroll past:

```
npm warn install-scripts 1 package had install scripts blocked because they are
npm warn install-scripts not covered by allowScripts:
npm warn install-scripts   better-sqlite3@12.11.1
```

To allow it once per install, use the flag above. To stop deciding each time:

```bash
npm config set allow-scripts=better-sqlite3 --location=user
```

On npm 10 and 11 — including the npm that Node 22 ships — install scripts run
by default and the flag is unnecessary, though harmless.

This is a workaround and not a fix. Tracked in
[#119](https://github.com/vivedly-labs/avise/issues/119), along with the one
change that would remove the problem rather than document it: Node's built-in
`node:sqlite`, which needs the project's supported Node floor settled first.

Agents declare what they are about to change before they change it. Colliding
plans are blocked pre-write rather than discovered at merge.

## License

Apache-2.0. See [LICENSE](LICENSE).
