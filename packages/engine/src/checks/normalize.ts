import { realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { replaceVolatile } from '../probe/compare.js';
import type { TestEntry, TestStatus } from './types.js';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
/** `12ms`, `1.5s`, `3 sec`, `2 minutes`: a number followed by a unit of time. */
const DURATION = /(?<![\w.])\d+(?:\.\d+)?\s?(?:ms|µs|us|s|sec|secs|seconds|min|mins|minutes)\b/g;

export const stripAnsi = (text: string): string => text.replace(ANSI, '');

export interface NormalizeContext {
  /** Folders of this run copy (the app root, the run folder, their real paths): replaced by `<rundir>`. */
  dirs: readonly string[];
}

/** The run-copy folders as they may appear in output: as given and as the real path. */
export function runDirsOf(dirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const dir of dirs) {
    if (dir === '') continue;
    out.add(dir);
    try {
      out.add(realpathSync(dir));
    } catch {
      /* gone already */
    }
  }
  return [...out].sort((a, b) => b.length - a.length); // longest first
}

/**
 * Makes two runs of the same code comparable: ANSI codes stripped, run-copy paths replaced by
 * `<rundir>`, timings replaced by `<duration>`, then the volatile-token rules of the probe
 * comparison (dates, uuids, long random tokens).
 */
export function normalizeText(text: string, context: NormalizeContext): string {
  let out = stripAnsi(text).replace(/\r\n/g, '\n');
  for (const dir of context.dirs) out = out.split(dir).join('<rundir>');
  return replaceVolatile(out.replace(DURATION, '<duration>'));
}

// ---------- TypeScript diagnostics ----------

/** `src/a.ts(3,7): error TS2339: message` */
const TSC_PLAIN = /^(?<file>[^\s(][^()]*)\((?<line>\d+),(?<col>\d+)\): error (?<code>TS\d+): (?<message>.*)$/;
/** `src/a.ts:3:7 - error TS2339: message` (the `--pretty` layout, without colours) */
const TSC_PRETTY = /^(?<file>[^\s:][^:]*):(?<line>\d+):(?<col>\d+) - error (?<code>TS\d+): (?<message>.*)$/;
/** A diagnostic that belongs to no file: `error TS18003: No inputs were found`. */
const TSC_GLOBAL = /^error (?<code>TS\d+): (?<message>.*)$/;

export interface Diagnostic {
  file: string | null;
  line: number | null;
  code: string;
  message: string;
}

export function parseDiagnosticLine(line: string): Diagnostic | null {
  const match = TSC_PLAIN.exec(line) ?? TSC_PRETTY.exec(line);
  if (match?.groups !== undefined) {
    const { file, line: row, code, message } = match.groups;
    return { file: (file as string).replace(/\\/g, '/').replace(/^\.\//, ''), line: Number(row), code: code as string, message: (message as string).trim() };
  }
  const global = TSC_GLOBAL.exec(line);
  if (global?.groups !== undefined) {
    return { file: null, line: null, code: global.groups.code as string, message: (global.groups.message as string).trim() };
  }
  return null;
}

/** The comparison key of a diagnostic: file, code and message, never the line (a line shifts with every edit above it). */
export const diagnosticKey = (diagnostic: Diagnostic): string =>
  `${diagnostic.file ?? '(no file)'}: ${diagnostic.code}: ${diagnostic.message}`;

/**
 * One key per `error TSxxxx` diagnostic found in the (already normalized) output lines, sorted:
 * a multiset, so a second identical error is a second entry.
 */
export function parseDiagnostics(lines: readonly string[]): string[] {
  const keys: string[] = [];
  for (const line of lines) {
    const diagnostic = parseDiagnosticLine(line.trim());
    if (diagnostic !== null) keys.push(diagnosticKey(diagnostic));
  }
  return keys.sort();
}

export const looksLikeTypeScriptOutput = (lines: readonly string[]): boolean => lines.some((line) => parseDiagnosticLine(line.trim()) !== null);

/** key -> how many times it occurs. */
export function countKeys(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/** Keys whose count in `next` is above their count in `reference`, once per extra occurrence group (`key` or `key (x2)`). */
export function newKeys(reference: readonly string[], next: readonly string[]): string[] {
  const before = countKeys(reference);
  const out: string[] = [];
  for (const [key, count] of countKeys(next)) {
    const extra = count - (before.get(key) ?? 0);
    if (extra > 0) out.push(extra > 1 ? `${key} (x${extra})` : key);
  }
  return out.sort();
}

// ---------- Vitest and Jest JSON reports ----------

const FAILED_TEST_RESULT = '(test file failed to run)';

function statusOf(value: unknown): TestStatus {
  switch (value) {
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'todo':
      return 'todo';
    default:
      return 'skipped'; // skipped, pending, disabled
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Vitest's own wording when a snapshot does not match, and when it does not exist yet in CI mode (the same text). */
const VITEST_SNAPSHOT = /^(?:Error: )?Snapshot `(.+)` mismatched\s*$/;
/** Jest's wording for a new snapshot that CI mode refuses to write. */
const JEST_NEW_SNAPSHOT = /New snapshot was not written/;

export interface ParseTestReportOptions extends NormalizeContext {
  /** The run copy's app root; test file paths are made relative to it. */
  appRoot: string;
  /**
   * Whether the snapshot named `key` exists for the test file `file` (relative path). Vitest says
   * "mismatched" both for a changed snapshot and for one that does not exist, so a failed test with
   * that message is a missing snapshot only when the snapshot file has no such key.
   */
  hasSnapshot?: (file: string, key: string) => boolean;
}

/**
 * Reads a Vitest or Jest JSON report (both write the same layout: `testResults[]` with
 * `assertionResults[]`). Returns null when the text is not such a report. A test file that fails
 * to load becomes one failed entry `(test file failed to run)`.
 */
export function parseTestReport(json: unknown, options: ParseTestReportOptions): TestEntry[] | null {
  if (!isObject(json) || !Array.isArray(json.testResults)) return null;
  const roots = runDirsOf([options.appRoot]);
  const relativeFile = (name: string): string => {
    for (const root of roots) {
      const rel = relative(root, name);
      if (!rel.startsWith('..') && rel !== '') return rel.replace(/\\/g, '/');
    }
    return normalizeText(name, options).replace(/\\/g, '/');
  };
  const seen = new Map<string, number>();
  const entries: TestEntry[] = [];
  const add = (entry: Omit<TestEntry, 'key'>): void => {
    const base = `${entry.file}::${entry.name}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    entries.push({ key: n === 1 ? base : `${base} #${n}`, ...entry });
  };
  for (const result of json.testResults) {
    if (!isObject(result) || typeof result.name !== 'string') continue;
    const file = relativeFile(result.name);
    const assertions = Array.isArray(result.assertionResults) ? result.assertionResults : [];
    if (assertions.length === 0 && result.status === 'failed') {
      const message = typeof result.message === 'string' ? result.message : '';
      const first = normalizeText(message, options).split('\n').find((line) => line.trim() !== '') ?? 'the test file could not be loaded';
      add({ file, name: FAILED_TEST_RESULT, status: 'failed', failure: first.trim().slice(0, 300), fileFailure: true });
      continue;
    }
    for (const assertion of assertions) {
      if (!isObject(assertion)) continue;
      const name = typeof assertion.fullName === 'string' ? assertion.fullName : typeof assertion.title === 'string' ? assertion.title : null;
      if (name === null) continue;
      const status = statusOf(assertion.status);
      const entry: Omit<TestEntry, 'key'> = { file, name: normalizeText(name, options), status };
      if (status === 'failed') {
        const messages = Array.isArray(assertion.failureMessages) ? assertion.failureMessages.filter((m): m is string => typeof m === 'string') : [];
        const raw = stripAnsi(messages[0] ?? '');
        const firstLine = raw.split('\n').find((line) => line.trim() !== '') ?? '';
        entry.failure = normalizeText(firstLine, options).trim().slice(0, 300);
        if (messages.some((message) => JEST_NEW_SNAPSHOT.test(stripAnsi(message)))) entry.missingSnapshot = true;
        const vitest = VITEST_SNAPSHOT.exec(firstLine.trim());
        if (vitest !== null && options.hasSnapshot !== undefined && !options.hasSnapshot(file, vitest[1] as string)) entry.missingSnapshot = true;
      }
      add(entry);
    }
  }
  return entries;
}
