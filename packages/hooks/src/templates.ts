/**
 * Hook templates. Both are opt-in: the default `avise init` leaves the system
 * advisory, because a false positive that blocks a legitimate write is the
 * fastest way to get the tool uninstalled.
 *
 * These are templates rather than code the hooks import, so that a user can
 * read exactly what will run before `--strict` installs it.
 */

/** The PreToolUse matcher Claude Code fires on, for Write and Edit. */
export const CLAUDE_HOOK_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';

/**
 * The `.claude/settings.json` fragment. A non-zero exit from the command
 * blocks the write, and the guard's stderr is shown to the agent.
 */
export function claudeHookEntry(guardCommand: string): {
  matcher: string;
  hooks: Array<{ type: 'command'; command: string }>;
} {
  return {
    matcher: CLAUDE_HOOK_MATCHER,
    hooks: [{ type: 'command', command: guardCommand }],
  };
}

/**
 * The guard shim Claude Code calls. It reads the PreToolUse JSON on stdin,
 * pulls out the file path, and defers the decision to `avise guard`.
 *
 * It fails *open* on its own errors — if the shim itself breaks, writes
 * continue. Only a real "no claim covers this file" answer blocks.
 */
export const CLAUDE_GUARD_SHIM = `#!/usr/bin/env node
// Installed by \`avise init --strict\`. Claude Code PreToolUse hook for
// Write/Edit: blocks a write that no held avise claim covers.
//
// Fails open on its own errors: a broken hook must not stop all work. Only a
// definite "nothing covers this file" answer blocks the write.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return null;
  }
}

const payload = readStdin();
const filePath =
  payload?.tool_input?.file_path ??
  payload?.tool_input?.notebook_path ??
  payload?.tool_input?.path ??
  null;

// Nothing to check: let it through.
if (!filePath) process.exit(0);

const agent = process.env.AVISE_AGENT_ID ?? process.env.AVISE_AGENT ?? '';
if (agent === '') {
  process.stderr.write(
    'avise: AVISE_AGENT_ID is not set, so this write cannot be checked against a claim.\\n' +
      'Call register_agent and export the agent_id as AVISE_AGENT_ID, or run ' +
      '\`avise init\` without --strict to keep avise advisory.\\n',
  );
  process.exit(2);
}

const result = spawnSync(
  process.execPath,
  [new URL('./guard-cli.mjs', import.meta.url).pathname, '--agent', agent, '--file', filePath],
  { encoding: 'utf8' },
);

if (result.error) {
  // The guard could not run at all. Fail open.
  process.exit(0);
}
if (result.stderr) process.stderr.write(result.stderr);
if (result.stdout) process.stderr.write(result.stdout);
process.exit(result.status === 0 ? 0 : 2);
`;

/**
 * The git pre-commit hook. Fails when a staged file is not covered by a held
 * claim. Opt-in, and skippable with AVISE_SKIP=1 for the cases a human
 * legitimately needs to commit outside the flow.
 */
export const PRE_COMMIT_HOOK = `#!/bin/sh
# Installed by \`avise init --strict\`.
# Fails the commit when a staged file is not covered by a held avise claim.
#
# Skip once:  AVISE_SKIP=1 git commit ...
# Remove:     rm .git/hooks/pre-commit  (or restore pre-commit.avise-backup)

if [ -n "$AVISE_SKIP" ]; then
  exit 0
fi

AGENT="\${AVISE_AGENT_ID:-\$AVISE_AGENT}"
if [ -z "$AGENT" ]; then
  echo "avise: AVISE_AGENT_ID is not set, so staged files cannot be checked." >&2
  echo "       Export the agent_id register_agent returned, or commit with AVISE_SKIP=1." >&2
  exit 1
fi

FAILED=""
for FILE in $(git diff --cached --name-only --diff-filter=ACMR); do
  if ! avise guard --agent "$AGENT" --file "$FILE" >/dev/null 2>&1; then
    FAILED="$FAILED  $FILE
"
  fi
done

if [ -n "$FAILED" ]; then
  echo "avise: these staged files are not covered by a claim you hold:" >&2
  printf '%s' "$FAILED" >&2
  echo "" >&2
  echo "       Declare and claim them first:" >&2
  echo "         declare_intent, then claim_scope" >&2
  echo "       Or commit anyway with: AVISE_SKIP=1 git commit ..." >&2
  exit 1
fi

exit 0
`;
