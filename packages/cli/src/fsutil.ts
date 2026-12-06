import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

/**
 * Filesystem helpers shared by `init` and `doctor`.
 *
 * Two rules hold throughout: never modify a file without backing it up first,
 * and never report a change that did not happen. `init` run twice must be a
 * no-op the second time, so every writer here returns whether it wrote.
 */

export type ChangeKind = 'created' | 'updated' | 'unchanged' | 'skipped';

export interface Change {
  kind: ChangeKind;
  path: string;
  /** One line, in the user's terms, on what happened and why. */
  detail: string;
  /** The backup written before an in-place edit, if any. */
  backup?: string;
}

/** Copies `path` to `path.avise-backup` before it is edited. */
export function backup(path: string): string {
  const target = `${path}.avise-backup`;
  copyFileSync(path, target);
  return target;
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Writes only when the content differs, so a second run changes nothing. */
export function writeIfChanged(path: string, content: string): Change {
  const existing = readText(path);
  if (existing === content) {
    return { kind: 'unchanged', path, detail: 'already up to date' };
  }
  mkdirSync(dirname(path), { recursive: true });
  if (existing === null) {
    writeFileSync(path, content, 'utf8');
    return { kind: 'created', path, detail: 'written' };
  }
  const backupPath = backup(path);
  writeFileSync(path, content, 'utf8');
  return { kind: 'updated', path, detail: 'rewritten', backup: backupPath };
}

/** Detects the dominant line ending so an edit does not churn the whole file. */
export function lineEnding(text: string): '\r\n' | '\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * Appends `line` to a file unless some line already matches `probe`.
 * Creates the file when absent. Backs up before an in-place edit.
 */
export function appendLineIfAbsent(
  path: string,
  line: string,
  probe: RegExp,
  header?: string,
): Change {
  const existing = readText(path);

  if (existing === null) {
    mkdirSync(dirname(path), { recursive: true });
    const body = header ? `${header}\n${line}\n` : `${line}\n`;
    writeFileSync(path, body, 'utf8');
    return { kind: 'created', path, detail: `created with ${JSON.stringify(line)}` };
  }

  if (probe.test(existing)) {
    return { kind: 'unchanged', path, detail: `already references ${JSON.stringify(line)}` };
  }

  const eol = lineEnding(existing);
  const backupPath = backup(path);
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? eol : '';
  const block = header ? `${eol}${header}${eol}${line}${eol}` : `${line}${eol}`;
  writeFileSync(path, `${existing}${prefix}${block}`, 'utf8');
  return {
    kind: 'updated',
    path,
    detail: `appended ${JSON.stringify(line)}`,
    backup: backupPath,
  };
}

export interface JsonMergeResult extends Change {
  /** The parsed document after the merge, for callers that need to inspect it. */
  document: Record<string, unknown>;
}

/**
 * Merges `mutate` into a JSON file, preserving everything already in it.
 * A file that is not valid JSON is left strictly alone and reported as
 * skipped — silently overwriting someone's config is worse than doing nothing.
 */
export function mergeJsonFile(
  path: string,
  mutate: (doc: Record<string, unknown>) => void,
): JsonMergeResult {
  const existing = readText(path);

  let doc: Record<string, unknown> = {};
  if (existing !== null && existing.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existing);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          kind: 'skipped',
          path,
          detail: 'left untouched: the file is JSON but not an object',
          document: {},
        };
      }
      doc = parsed as Record<string, unknown>;
    } catch (err) {
      return {
        kind: 'skipped',
        path,
        detail: `left untouched: not valid JSON (${(err as Error).message})`,
        document: {},
      };
    }
  }

  const before = JSON.stringify(doc);
  mutate(doc);
  const after = JSON.stringify(doc);

  if (existing !== null && before === after) {
    return { kind: 'unchanged', path, detail: 'already configured', document: doc };
  }

  const eol = existing === null ? '\n' : lineEnding(existing);
  const serialized = JSON.stringify(doc, null, 2).replace(/\n/g, eol) + eol;

  mkdirSync(dirname(path), { recursive: true });
  if (existing === null) {
    writeFileSync(path, serialized, 'utf8');
    return { kind: 'created', path, detail: 'created', document: doc };
  }
  const backupPath = backup(path);
  writeFileSync(path, serialized, 'utf8');
  return { kind: 'updated', path, detail: 'merged', backup: backupPath, document: doc };
}

/** Repo-relative, forward-slashed: the form `file:` scope keys use. */
export function toRepoRelativePosix(repoRoot: string, filePath: string): string {
  const abs = resolve(filePath);
  const rel = relative(resolve(repoRoot), abs);
  if (rel === '') return '.';
  return rel.split(sep).join('/');
}

export function isInside(repoRoot: string, filePath: string): boolean {
  const rel = relative(resolve(repoRoot), resolve(filePath));
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(`..${sep}`);
}

export function fileExists(path: string): boolean {
  return existsSync(path);
}
