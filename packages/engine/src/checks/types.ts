import type { CommandEndReason } from '../run/command.js';

/** Bumped whenever Riron's normalization or comparison of a check result changes: it is part of every cache key. */
export const CHECKS_VERSION = 'checks-1';

export const CHECK_IDS = ['build', 'typecheck', 'lint', 'test'] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export type CheckEndReason = CommandEndReason;

/** What was compared for a check. */
export type CheckMode =
  /** The exit status. */
  | 'status'
  /** TypeScript diagnostics, as a multiset of keys. */
  | 'diagnostics'
  /** Each test by name (a Vitest or Jest JSON report). */
  | 'tests';

export type CheckVerdict = 'same-pass' | 'same-fail' | 'new-failure' | 'fixed' | 'absent' | 'flaky' | 'could-not-verify';

export const CHECK_VERDICTS: readonly CheckVerdict[] = [
  'same-pass',
  'same-fail',
  'new-failure',
  'fixed',
  'absent',
  'flaky',
  'could-not-verify',
];

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'todo';

export interface TestEntry {
  /** `<test file relative to the project>::<full name>`. Unique within one result; a repeated name gets ` #2`, ` #3`. */
  key: string;
  file: string;
  name: string;
  status: TestStatus;
  /** First line of the failure message, normalized (failed tests only). */
  failure?: string;
  /** A failed test whose snapshot does not exist yet (CI mode does not write one). */
  missingSnapshot?: boolean;
  /** The test file itself failed to load; it has no tests of its own. */
  fileFailure?: boolean;
}

/** One run of a check in a copy, kept on the result when the check was run more than once. */
export interface Attempt {
  purpose: 'first' | 'retry' | 'reverify' | 'sleep-rerun';
  exitCode: number | null;
  endReason?: CheckEndReason;
  durationMs: number;
  /** Time the machine was suspended (asleep) during this run, when it was. */
  suspendedMs?: number;
  /** Failing tests of this run (`tests` mode). */
  failedTests?: string[];
}

/**
 * The normalized outcome of running one check on one version. This is what is cached for a
 * reference tree. Timings and memory are kept for the kill and timeout rules (§3a).
 */
export interface CheckResult {
  checkId: CheckId;
  /** The script name that was run (`typecheck`, `tsc`, ...). */
  scriptName: string;
  /** The script text of this version. */
  scriptText: string;
  /** argv with run-copy paths replaced; for display and for the fingerprint's record. */
  argv: string[];
  mode: CheckMode;
  /** `test` only: every test of the suite (`full`) or only the tests related to the changed files. */
  scope: 'full' | 'related';
  endReason: CheckEndReason;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  /** The time limit this run was under (the new version's may be shorter than the configured one: see `adaptiveTimeoutMs`). */
  timeoutMs?: number;
  /** Time the machine was suspended (asleep) during the run; not counted in `durationMs` or against the limit. */
  suspendedMs?: number;
  peakRssMb: number;
  /** One entry per occurrence (a multiset), sorted. `diagnostics` mode only. */
  diagnostics?: string[];
  /** `tests` mode only. */
  tests?: TestEntry[];
  /** Last lines of output, normalized. */
  outputTail: string[];
  firstErrorLine?: string;
  /** Every run behind this result, when there was more than one (a reference retry, a re-verification). */
  attempts?: Attempt[];
  /** Notes made while running (for example that the JSON report was unreadable). */
  notes: string[];
}

/** Everything the cache key depends on besides the tree id and the check id. */
export interface FingerprintInput {
  checkId: CheckId;
  argv: string[];
  scriptText: string;
  packageManager: string;
  packageManagerVersion: string;
  nodeVersion: string;
  /** sha256 over the lockfile and package.json. */
  dependencyHash: string;
  checksVersion: string;
  /**
   * The checks that ran in the same run copy up to and including this one, in order. A result
   * produced after a different sequence (for example without the build before the tests) is a miss.
   */
  order: CheckId[];
}

export type SignalKind = `${CheckId}-script-changed` | 'removed-tests' | 'newly-skipped';

/** A test-weakening signal. Recorded and printed; never a finding in v0. */
export interface CheckSignal {
  kind: SignalKind;
  checkId: CheckId;
  message: string;
  /** Test names (at most 20) for `removed-tests` and `newly-skipped`. */
  names?: string[];
}

export interface ResultSummary {
  /** Time of the run that is reported (the first run when there was a re-run; see `attempts`). */
  durationMs: number;
  /** The time limit this run was under. */
  timeoutMs?: number;
  /** Time the machine was suspended (asleep) during the reported run, when it was. */
  suspendedMs?: number;
  /** How the time splits when the check ran more than once: one entry per run. */
  attempts?: { purpose: Attempt['purpose']; durationMs: number; endReason?: CheckEndReason; exitCode: number | null; suspendedMs?: number }[];
  peakRssMb: number;
  endReason: CheckEndReason;
  exitCode: number | null;
  /** Served from the cache instead of run. */
  cached: boolean;
  tests?: number;
  diagnostics?: number;
}

/** One line of the report's `checks` section. */
export interface CheckReportEntry {
  id: CheckId;
  verdict: CheckVerdict;
  /** Words for the CLI line, for example `2 new errors`. */
  detail: string;
  /** The new version's script text. */
  script?: string;
  /** The time limit the new version's run was under (adaptive when the reference's duration was known). */
  timeoutMs?: number;
  /** Why a check could not be verified or is absent. */
  reason?: string;
  mode?: CheckMode;
  scope?: 'full' | 'related';
  /** `test` in related mode: how many tests ran on the new version. */
  relatedTests?: number;
  reference?: ResultSummary;
  next?: ResultSummary;
  /** Diagnostics or test names that are new failures (at most 20). */
  newItems: string[];
  /** Items that fail in both versions (a count; never a finding). */
  sameFailCount: number;
  /** Notes such as `new test needs a snapshot: <name>`. */
  notes: string[];
  signals: CheckSignal[];
  /** `flaky` or flake-guard record: both runs of the failing tests. */
  flake?: {
    failedFirst: string[];
    failedAgain: string[];
    firstRunMs: number;
    rerunMs: number;
    rerunEndReason: CheckEndReason;
    rerunTimeoutMs?: number;
    /** Time the machine was suspended during the first run or the re-run, when it was. */
    firstSuspendedMs?: number;
    rerunSuspendedMs?: number;
  };
  /**
   * Present when the check was run once more because the machine slept during the run behind a
   * `new-failure` or `flaky` verdict (Revision 3, B): how long it slept in the first run (and in the flake-guard
   * re-run), whether the re-run slept too, and whether the re-run's verdict replaced the first.
   */
  sleepRerun?: { slept: string; firstSuspendedMs: number; rerunSuspendedMs?: number; replaced: boolean };
  firstErrorLine?: string;
}

export interface DependencyRecord {
  changed: true;
  verified: boolean;
  manager: string;
  reason?: string;
  /** Package entries looked at, and the time it took (ms). */
  entries?: number;
  ms?: number;
}

export interface ChecksSection {
  /**
   * `ran`: checks were looked at. `skipped`: nothing was run (documentation-only change, or turned off).
   * `could-not-verify`: dependencies changed or the project cannot run them.
   */
  status: 'ran' | 'skipped' | 'could-not-verify';
  reason?: string;
  checks: CheckReportEntry[];
  changed: { added: number; modified: number; deleted: number; files: string[] };
  /**
   * Present on a turn where the dependencies changed (Task 7d): whether the project's `node_modules`
   * was verified to match the new lockfile, and why not when it was not.
   */
  dependencies?: DependencyRecord;
  /** Reference check results served from the cache, over all that were needed. */
  cache: { hits: number; needed: number; ratePercent: number | null };
  /** `latencyMs`: from the start of the whole job (the settle) to the end of the fast checks. */
  timing: { totalMs: number; referenceMs: number; nextMs: number; latencyMs?: number };
  warnings: string[];
}
