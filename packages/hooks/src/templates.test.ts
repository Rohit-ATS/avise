import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLAUDE_GUARD_SHIM,
  CLAUDE_HOOK_MATCHER,
  claudeHookEntry,
  PRE_COMMIT_HOOK,
} from './templates.js';

test('the Claude Code matcher covers every write-shaped tool', () => {
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    assert.match(CLAUDE_HOOK_MATCHER, new RegExp(`\\b${tool}\\b`), `${tool} must be matched`);
  }
  // Read-shaped tools must not be intercepted: avise gates writes, not reads.
  for (const tool of ['Read', 'Grep', 'Glob', 'Bash']) {
    assert.doesNotMatch(CLAUDE_HOOK_MATCHER, new RegExp(`\\b${tool}\\b`));
  }
});

test('claudeHookEntry produces a settings.json entry with the given command', () => {
  const entry = claudeHookEntry('node /abs/path/shim.mjs');
  assert.equal(entry.matcher, CLAUDE_HOOK_MATCHER);
  assert.equal(entry.hooks.length, 1);
  assert.equal(entry.hooks[0]!.type, 'command');
  assert.equal(entry.hooks[0]!.command, 'node /abs/path/shim.mjs');
});

test('the PreToolUse shim fails open on its own errors', () => {
  // A hook that breaks must not stop all work in the repo. Only a definite
  // "no claim covers this file" answer may block a write.
  assert.match(CLAUDE_GUARD_SHIM, /Fails open on its own errors/);
  assert.match(CLAUDE_GUARD_SHIM, /if \(!filePath\) process\.exit\(0\)/);
  assert.match(CLAUDE_GUARD_SHIM, /if \(result\.error\)[\s\S]*?process\.exit\(0\)/);
  // A malformed payload yields null, which reaches the !filePath exit above.
  assert.match(CLAUDE_GUARD_SHIM, /function readStdin[\s\S]*?return null;/);
});

test('the PreToolUse shim reads the file path from every field Claude Code uses', () => {
  for (const field of ['file_path', 'notebook_path', 'path']) {
    assert.match(CLAUDE_GUARD_SHIM, new RegExp(`tool_input\\?\\.${field}`));
  }
  assert.match(CLAUDE_GUARD_SHIM, /AVISE_AGENT_ID/);
  assert.match(CLAUDE_GUARD_SHIM, /process\.exit\(result\.status === 0 \? 0 : 2\)/);
});

test('the shim explains itself when the agent id is missing', () => {
  // Blocking with no explanation would leave the agent stuck with no way out.
  assert.match(CLAUDE_GUARD_SHIM, /AVISE_AGENT_ID is not set/);
  assert.match(CLAUDE_GUARD_SHIM, /Call register_agent/);
  assert.match(CLAUDE_GUARD_SHIM, /without --strict to keep avise advisory/);
});

test('the pre-commit hook fails open when the guard cannot run', () => {
  // Over-blocking is what gets the tool uninstalled, so only a definite
  // exit 1 from the guard may stop a commit.
  assert.match(PRE_COMMIT_HOOK, /case "\$STATUS" in/);
  assert.match(PRE_COMMIT_HOOK, /could not check \$FILE \(guard exited \$STATUS\); allowing the commit/);
  assert.match(PRE_COMMIT_HOOK, /Fail open: a broken check must not stop the commit/);
});

test('the pre-commit hook does not police human commits', () => {
  // No agent id means a person is committing. avise coordinates agents.
  assert.match(PRE_COMMIT_HOOK, /AVISE_AGENT_ID is not set/);
  assert.match(PRE_COMMIT_HOOK, /expected for a human commit/);
  assert.match(
    PRE_COMMIT_HOOK,
    /That is expected for a human commit[\s\S]*?exit 0/,
    'a missing agent id must allow the commit, not block it',
  );
});

test('the pre-commit hook checks staged files and never traps a human', () => {
  assert.match(PRE_COMMIT_HOOK, /^#!\/bin\/sh/);
  assert.match(PRE_COMMIT_HOOK, /git diff --cached --name-only --diff-filter=ACMR/);
  assert.match(PRE_COMMIT_HOOK, /avise guard --agent/);

  // An escape hatch, documented in the hook itself.
  assert.match(PRE_COMMIT_HOOK, /if \[ -n "\$AVISE_SKIP" \]/);
  assert.match(PRE_COMMIT_HOOK, /AVISE_SKIP=1 git commit/);
  assert.match(PRE_COMMIT_HOOK, /# Remove: {5}rm \.git\/hooks\/pre-commit/);

  // Diagnostics go to stderr, so they are visible during a failed commit.
  assert.match(PRE_COMMIT_HOOK, /not covered by a claim you hold:" >&2/);
  assert.match(PRE_COMMIT_HOOK, /declare_intent, then claim_scope/);
});

test('neither hook is installed by default: both are opt-in', () => {
  for (const template of [CLAUDE_GUARD_SHIM, PRE_COMMIT_HOOK]) {
    assert.match(template, /avise init --strict/, 'each hook says what installed it');
  }
});
