/**
 * `avise health` — whether avise is working, as six numbers from this ledger.
 *
 * `doctor` says whether avise is installed. Every check it makes passes on a
 * repository where nobody has declared an intent in a week, which is how a
 * tool like this one actually dies: not uninstalled, just unused, with the
 * install check reporting green the whole way down.
 *
 * Three things about this command are deliberate.
 *
 * It is LOCAL. No network, no telemetry, nothing phoned home. The numbers are
 * read out of the ledger file and printed; the maintainer sees them only if a
 * user chooses to paste them. That is also why the page has to read in
 * isolation: every line carries its own range and its own remedy, because the
 * person reading it may be a stranger to the repository that produced it.
 *
 * It APPENDS NOTHING. Typed against `ReadOnlyLedger`, which is the subset of
 * the ledger surface that provably does not write — `status()` and the other
 * live-state reads reap lapsed leases and append `claim.expired` as they go,
 * and a command whose whole job is to report on the log must not add to the
 * log it is reporting on. Reaching for one of those here is a compile error.
 *
 * It DECIDES NOTHING. The derivations and the thresholds live in
 * `@avise/core`'s `healthReport`, as a pure function of the events; this file
 * is a renderer. Exit code is 0 whether the numbers are healthy or not: health
 * is a report, not a test, and a CI job that wants to fail picks its own
 * thresholds out of `--json`.
 */

import { healthReport, type HealthMetric, type HealthReport } from '@avise/core';
import type { ReadOnlyLedger } from '@avise/ledger';
import type { CommandOutput } from './commands.js';

export interface HealthCommandOptions {
  json?: boolean;
  /** The moment to report as of. A parameter so the page is testable. */
  now?: number;
  /** Shown in the header, so a pasted page says which ledger it came from. */
  dbPath?: string;
}

/** The widest column, so the ranges line up under each other. */
const LABEL_WIDTH = 31;
const VALUE_WIDTH = 16;

function mark(metric: HealthMetric): string {
  switch (metric.status) {
    case 'attention':
      return '  warn ';
    case 'unmeasured':
      return '  --   ';
    default:
      return '  ok   ';
  }
}

function pad(text: string, width: number): string {
  return text.length >= width ? `${text} ` : text.padEnd(width, ' ');
}

/** `2026-12-08 21:04 UTC`. UTC, so two people reading one paste agree. */
function stamp(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Wraps a remedy to the terminal's usual width, indented under its metric.
 *
 * Hand-wrapped prose in the source would be wrong here: these sentences are
 * written once and have to stay readable whether or not the metric's label
 * changes length.
 */
function wrap(text: string, indent: string, width = 78): string[] {
  const out: string[] = [];
  let line = indent;
  for (const word of text.split(/\s+/)) {
    if (line.length > indent.length && line.length + 1 + word.length > width) {
      out.push(line);
      line = indent;
    }
    line += line.length > indent.length ? ` ${word}` : word;
  }
  if (line.trim() !== '') out.push(line);
  return out;
}

export function renderHealth(report: HealthReport, dbPath?: string): string {
  const lines: string[] = ['avise health', ''];
  lines.push(
    `  Last ${report.window.days} days, ending ${stamp(report.window.toAt)}.` +
      ` ${report.events.inWindow} of ${report.events.total} events in the log fall inside it.`,
  );
  if (dbPath !== undefined) lines.push(`  Ledger: ${dbPath}`);
  lines.push(
    '  Computed here, from this ledger alone: nothing was sent anywhere, and reading it',
  );
  lines.push('  recorded nothing.');
  lines.push('');

  for (const metric of report.metrics) {
    lines.push(
      `${mark(metric)}${pad(metric.label, LABEL_WIDTH)}${pad(metric.display, VALUE_WIDTH)}healthy ${metric.healthy}`,
    );
    lines.push(`         ${metric.sample}`);
    // The remedy prints when the number is out of range or was never
    // measured. A fix under a healthy line is noise, and a page that is all
    // noise is a page nobody reads twice.
    if (metric.status !== 'ok') {
      lines.push(...wrap(metric.advice, '         '));
    }
    lines.push('');
  }

  if (report.events.total === 0) {
    lines.push('  This ledger holds no events at all, so nothing above is a measurement.');
    lines.push('  Register an agent and declare an intent, then run this again.');
  } else if (report.attention === 0) {
    lines.push(
      report.unmeasured === 0
        ? '  Every number is in range.'
        : `  Every measured number is in range; ${report.unmeasured} could not be measured yet.`,
    );
  } else {
    lines.push(
      `  ${report.attention} number${report.attention === 1 ? '' : 's'} need${report.attention === 1 ? 's' : ''} attention` +
        (report.unmeasured > 0 ? `, ${report.unmeasured} not measured yet.` : '.'),
    );
  }
  lines.push('');
  lines.push('  avise health --json   the same report, machine-readable');
  lines.push('  avise doctor          whether avise is installed, as opposed to working');
  lines.push('  docs/health.md        what each number is derived from, and what it cannot see');

  return lines.join('\n');
}

/**
 * The command. Reads the event log once and renders it.
 *
 * Exit code 0 always: see the note at the top of this file.
 */
export function health(
  ledger: ReadOnlyLedger,
  opts: HealthCommandOptions = {},
): CommandOutput {
  const report = healthReport(ledger.events(), { now: opts.now ?? Date.now() });
  if (opts.json === true) {
    return { text: JSON.stringify(report, null, 2), code: 0 };
  }
  return {
    text: renderHealth(report, opts.dbPath),
    code: 0,
  };
}
