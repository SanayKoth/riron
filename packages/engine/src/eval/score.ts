import { TAG_NAMES, TAG_VALUES } from './types.js';
import type {
  CaseRun,
  CaseTags,
  EvalCase,
  ExpectedFinding,
  ExpectedProbe,
  RunFinding,
  RunProbeInfo,
  RunResults,
  TagName,
} from './types.js';

/** Beta targets from the plan (shown next to each metric). */
export const BETA_TARGETS = {
  precision: '>= 50 %',
  falsePositivesPer100: '<= 3',
  recall: '>= 40 %',
} as const;

export const CONFIRMED_NOT_AVAILABLE = 'n/a: no confirmed findings until the gate (Task 10)';

export type BugOutcome = 'caught' | 'change-only' | 'missed' | 'could-not-verify' | 'error';
export type CleanOutcome = 'ok' | 'false-positive' | 'could-not-verify' | 'error';
export type RunOutcome = BugOutcome | CleanOutcome;

/** Probe verdicts that make a missed bug a `change-only` (the probe did see something different). */
const CHANGE_VERDICTS: readonly string[] = ['changed', 'only-in-new', 'only-in-reference'];

// ---------- matching ----------

function pathSegments(path: string): string[] {
  const q = path.indexOf('?');
  return (q === -1 ? path : path.slice(0, q)).split('/').filter((segment) => segment !== '');
}

/**
 * Same method, and the paths match segment by segment (query string ignored, same number of
 * segments). `expected` is the case entry; `actual` is the concrete path the probe sent. An entry
 * segment `:name` matches any value; a concrete entry segment matches only the same value, so a
 * probe bound to `t-41` does not match `/todos/t-999`, and a probe segment still left as a
 * template (no binding recorded) matches only a `:name` entry segment. Bodies are not compared.
 */
export function httpProbeMatches(expected: { method: string; path: string }, actual: { method: string; path: string }): boolean {
  if (expected.method.toUpperCase() !== actual.method.toUpperCase()) return false;
  const a = pathSegments(expected.path);
  const b = pathSegments(actual.path);
  if (a.length !== b.length) return false;
  return a.every((segment, index) => segment.startsWith(':') || segment === b[index]);
}

export function probeMatches(expected: ExpectedProbe, actual: RunProbeInfo | undefined): boolean {
  if (actual === undefined) return false;
  if (expected.kind === 'http') {
    return actual.kind === 'http' && httpProbeMatches(expected, { method: actual.method, path: actual.sentPath ?? actual.path });
  }
  return (
    actual.kind === 'cli' &&
    expected.bin === actual.bin &&
    expected.args.length === actual.args.length &&
    expected.args.every((arg, index) => arg === actual.args[index])
  );
}

/**
 * A finding matches an expected entry when the kinds are equal (or the entry is `any`, which
 * needs a probe and so never matches a finding without one) and the probes match. Finding kinds
 * the scorer does not know are accepted as they are.
 */
export function findingMatches(expected: ExpectedFinding, finding: RunFinding): boolean {
  if (expected.kind === 'any') {
    return expected.probe !== undefined && finding.probe !== undefined && probeMatches(expected.probe, finding.probe);
  }
  if (expected.kind !== finding.kind) return false;
  if (expected.kind === 'check-regression') {
    if (expected.check !== undefined && finding.checks?.includes(expected.check) !== true) return false;
    // A test name is matched against the failing tests the finding lists (`<file>::<full name>`).
    return expected.test === undefined || (finding.items ?? []).some((item) => item.slice(item.indexOf('::') + 2) === expected.test);
  }
  if (expected.probe === undefined) return finding.probe === undefined;
  return probeMatches(expected.probe, finding.probe);
}

// ---------- per-run scoring ----------

export interface ScoredFinding {
  kind: string;
  probe: string;
  summary: string;
  valid: boolean;
  /** Matches `expect.findings` (so the bug counts as caught). */
  expected: boolean;
}

export interface RunScore {
  caseId: string;
  repeat: number;
  type: 'bug' | 'clean';
  status: CaseRun['status'];
  outcome: RunOutcome;
  /** A completed inspection: the report status is `compared`, `new-version-fails-to-start` or `skipped` (documentation only). */
  completed: boolean;
  findings: ScoredFinding[];
  validFindings: number;
  invalidFindings: number;
  tags?: CaseTags;
  reason?: string;
  /** Bugs only, with fast checks on: which stage gave a valid finding. */
  stage?: Stage;
  /** Bugs only: a valid probe or start finding (not a check-regression), with or without the fast checks. */
  probeCaught?: boolean;
  /** Differences from `expect.checks` / the outcome `could-not-verify` (empty or absent: as expected). */
  expectationProblems?: string[];
  /** The signals the case expects, and which of them the report did not carry. */
  signals?: { expected: string[]; missing: string[] };
}

/** Where a run differs from what its case expects of the inspection status, the fast checks and the findings (cases that state `expect.checks` or the outcome `could-not-verify`). */
export function expectationProblems(run: CaseRun, testCase: EvalCase): string[] {
  const { outcome, checks } = testCase.expect;
  if (outcome !== 'could-not-verify' && checks === undefined) return [];
  const problems: string[] = [];
  if (outcome === 'could-not-verify') {
    if (run.status !== 'could-not-verify') problems.push(`expected the inspection to be could-not-verify, got ${run.status}`);
    if (run.findings.length > 0) problems.push(`expected no findings, got ${run.findings.length}`);
  }
  // a run with the fast checks turned off (--no-checks) has no checks section: nothing to compare
  if (checks !== undefined && run.checks !== undefined && run.checks.status !== checks.status) problems.push(`expected the fast checks to be ${checks.status}, got ${run.checks.status}`);
  return problems;
}

export type Stage = 'probes' | 'checks' | 'both' | 'neither';

function describeFindingProbe(finding: RunFinding): string {
  return finding.probe?.description ?? '(no probe)';
}

export function scoreRun(run: CaseRun, testCase: EvalCase): RunScore {
  const completed = run.status === 'compared' || run.status === 'new-version-fails-to-start' || run.status === 'skipped';
  const expectedFindings = testCase.type === 'bug' ? (testCase.expect.findings ?? []) : [];
  const alsoValid = testCase.type === 'bug' ? testCase.expect.alsoValid : undefined;

  const findings: ScoredFinding[] = run.findings.map((finding) => {
    const expected = expectedFindings.some((entry) => findingMatches(entry, finding));
    const valid =
      testCase.type === 'bug' &&
      (expected || alsoValid === 'any' || (Array.isArray(alsoValid) && alsoValid.some((entry) => findingMatches(entry, finding))));
    return { kind: finding.kind, probe: describeFindingProbe(finding), summary: finding.summary, valid, expected };
  });

  let outcome: RunOutcome;
  if (run.status === 'error') outcome = 'error';
  else if (run.status === 'could-not-verify') outcome = 'could-not-verify';
  else if (testCase.type === 'clean') outcome = findings.length > 0 ? 'false-positive' : 'ok';
  else if (findings.some((finding) => finding.expected)) outcome = 'caught';
  else {
    const sawChange = expectedFindings.some(
      (entry) =>
        entry.probe !== undefined &&
        run.verdicts.some((verdict) => CHANGE_VERDICTS.includes(verdict.verdict) && probeMatches(entry.probe as ExpectedProbe, verdict.probe)),
    );
    outcome = sawChange ? 'change-only' : 'missed';
  }

  const validFindings = findings.filter((finding) => finding.valid).length;
  let stage: Stage | undefined;
  let probeCaught: boolean | undefined;
  if (testCase.type === 'bug') {
    const isValid = (finding: RunFinding): boolean =>
      expectedFindings.some((entry) => findingMatches(entry, finding)) ||
      alsoValid === 'any' ||
      (Array.isArray(alsoValid) && alsoValid.some((entry) => findingMatches(entry, finding)));
    // When the checks skipped the probe stage, the probe findings come from the shadow run of the probe stage alone.
    const probeFindings = (run.probeShadow?.findings ?? run.findings).filter((finding) => finding.kind !== 'check-regression');
    const probes = probeFindings.some(isValid);
    probeCaught = probes;
    if (run.checks !== undefined) {
      const checks = run.findings.some((finding) => finding.kind === 'check-regression' && isValid(finding));
      stage = probes && checks ? 'both' : probes ? 'probes' : checks ? 'checks' : 'neither';
    }
  }
  const expectedSignals = testCase.expect.signals ?? [];
  const carried = new Set(run.checks?.signals ?? []);
  const problems = run.status === 'error' ? [] : expectationProblems(run, testCase);
  return {
    caseId: run.caseId,
    repeat: run.repeat,
    type: testCase.type,
    status: run.status,
    outcome,
    completed,
    findings,
    validFindings,
    invalidFindings: findings.length - validFindings,
    ...(testCase.tags === undefined ? {} : { tags: testCase.tags }),
    ...(stage === undefined ? {} : { stage }),
    ...(probeCaught === undefined ? {} : { probeCaught }),
    ...(run.reason === undefined ? {} : { reason: run.reason }),
    ...(problems.length === 0 ? {} : { expectationProblems: problems }),
    ...(expectedSignals.length === 0
      ? {}
      : { signals: { expected: [...expectedSignals], missing: expectedSignals.filter((name) => !carried.has(name)) } }),
  };
}

// ---------- metrics ----------

export interface Ratio {
  numerator: number;
  denominator: number;
  /** null when the denominator is 0: never shown as 0 % or 100 %. */
  percent: number | null;
}

export interface Rate {
  invalid: number;
  completed: number;
  /** Per 100 completed inspections; null when there are none. */
  per100: number | null;
}

export interface InconsistentCase {
  caseId: string;
  outcomes: RunOutcome[];
}

export interface Spread {
  median: number;
  max: number;
}

export interface PerCheckScore {
  /** Case runs in which this check was compared (not absent). */
  runs: number;
  /** Time of the check on the new version (all runs where it ran). */
  nextMs: Spread | null;
  /** Time of the check on the reference, over the runs where it was not served from the cache. */
  referenceMs: Spread | null;
  verdicts: Record<string, number>;
}

/** The numbers for the fast checks (absent when the run had them off). */
export interface ChecksScore {
  /** Case runs whose fast checks ran. */
  runs: number;
  /** Case runs that skipped them (documentation-only change). */
  skipped: number;
  /** From the start of the inspection to the result of the fast checks. */
  latencyMs: Spread | null;
  /** Reference check results served from the cache, over all needed. */
  cache: Ratio;
  perCheck: Record<string, PerCheckScore>;
  /** Bug case ids by the stage that gave a valid finding (repeats are listed once per run). */
  byStage: Record<Stage, string[]>;
  /** Expected signals found over expected signals. */
  signals: Ratio;
  missingSignals: { caseId: string; repeat: number; signal: string }[];
  /**
   * Runs whose inspection is could-not-verify while the fast checks ran (a dependency-change turn:
   * the probe stage cannot run, the checks did). App behaviour was not checked. A bug run whose checks
   * caught it has the inspection status `compared` (the probe stage is skipped after a check failure),
   * so it is counted as `caught`, not here. Case ids, once per run.
   */
  checksOnlyVerifications: { count: number; caseIds: string[] };
}

export interface Score {
  corpusVersion: string;
  runs: number;
  repeats: number;
  completedInspections: number;
  completedCleanRuns: number;
  outcomes: Partial<Record<RunOutcome, number>>;
  couldNotVerify: Ratio;
  precision: Ratio;
  falsePositivesPer100: Rate;
  falsePositivesPer100CleanOnly: Rate;
  /** Planted-bug recall with the fast checks: the headline v1 figure. */
  recall: Ratio;
  /** The same denominator, counting only bugs with a valid probe or start finding (what a project with no tests gets). */
  recallProbeOnly: Ratio;
  recallBy: Record<TagName, Record<string, Ratio>>;
  confirmed: { precision: string; falsePositivesPer100: string };
  inconsistent: InconsistentCase[];
  /** Runs that differ from the `expect.checks` or `could-not-verify` outcome their case states. */
  expectationMismatches: { caseId: string; repeat: number; problems: string[] }[];
  checks?: ChecksScore;
  runScores: RunScore[];
}

function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return { median: Math.round(median), max: Math.round(sorted[sorted.length - 1] as number) };
}

/** Pure: the fast-check numbers over the runs that have a `checks` record; undefined when none do. */
export function scoreChecks(results: Pick<RunResults, 'runs'>, runScores: readonly RunScore[]): ChecksScore | undefined {
  const withChecks = results.runs.filter((run) => run.checks !== undefined);
  if (withChecks.length === 0) return undefined;
  const ran = withChecks.filter((run) => run.checks?.status === 'ran');
  let hits = 0;
  let needed = 0;
  const times = new Map<string, { next: number[]; reference: number[]; verdicts: Record<string, number>; runs: number }>();
  for (const run of ran) {
    hits += run.checks?.cache.hits ?? 0;
    needed += run.checks?.cache.needed ?? 0;
    for (const check of run.checks?.perCheck ?? []) {
      if (check.verdict === 'absent') continue;
      const entry = times.get(check.id) ?? { next: [], reference: [], verdicts: {}, runs: 0 };
      entry.runs += 1;
      entry.verdicts[check.verdict] = (entry.verdicts[check.verdict] ?? 0) + 1;
      if (check.nextMs > 0) entry.next.push(check.nextMs);
      if (!check.referenceCached && check.referenceMs > 0) entry.reference.push(check.referenceMs);
      times.set(check.id, entry);
    }
  }
  const perCheck: Record<string, PerCheckScore> = {};
  for (const [id, entry] of [...times].sort(([a], [b]) => (a < b ? -1 : 1))) {
    perCheck[id] = { runs: entry.runs, nextMs: spread(entry.next), referenceMs: spread(entry.reference), verdicts: entry.verdicts };
  }
  let expectedSignals = 0;
  const missingSignals: ChecksScore['missingSignals'] = [];
  for (const run of runScores) {
    if (run.signals === undefined) continue;
    expectedSignals += run.signals.expected.length;
    for (const signal of run.signals.missing) missingSignals.push({ caseId: run.caseId, repeat: run.repeat, signal });
  }
  const byStage: Record<Stage, string[]> = { probes: [], checks: [], both: [], neither: [] };
  for (const run of runScores) if (run.stage !== undefined) byStage[run.stage].push(run.caseId);
  return {
    runs: ran.length,
    byStage,
    skipped: withChecks.filter((run) => run.checks?.status === 'skipped').length,
    latencyMs: spread(ran.map((run) => run.checks?.latencyMs ?? 0)),
    cache: ratio(hits, needed),
    perCheck,
    signals: ratio(expectedSignals - missingSignals.length, expectedSignals),
    missingSignals,
    checksOnlyVerifications: (() => {
      const caseIds = withChecks.filter((run) => run.status === 'could-not-verify' && run.checks?.status === 'ran').map((run) => run.caseId);
      return { count: caseIds.length, caseIds };
    })(),
  };
}

function ratio(numerator: number, denominator: number): Ratio {
  return { numerator, denominator, percent: denominator === 0 ? null : (numerator / denominator) * 100 };
}

function rate(invalid: number, completed: number): Rate {
  return { invalid, completed, per100: completed === 0 ? null : (invalid / completed) * 100 };
}

export interface ScoreCorpus {
  version: string;
  cases: readonly EvalCase[];
}

/** Pure: turns raw results into the metrics. Throws when a run names a case the corpus does not have. */
export function score(results: Pick<RunResults, 'runs' | 'corpusVersion'>, corpus: ScoreCorpus): Score {
  const byId = new Map(corpus.cases.map((testCase) => [testCase.id, testCase]));
  const runScores = results.runs.map((run) => {
    const testCase = byId.get(run.caseId);
    if (testCase === undefined) throw new Error(`results mention the case "${run.caseId}", which is not in the corpus`);
    return scoreRun(run, testCase);
  });

  const outcomes: Partial<Record<RunOutcome, number>> = {};
  for (const run of runScores) outcomes[run.outcome] = (outcomes[run.outcome] ?? 0) + 1;

  const completed = runScores.filter((run) => run.completed);
  const completedClean = completed.filter((run) => run.type === 'clean');
  const allFindings = runScores.reduce((sum, run) => sum + run.findings.length, 0);
  const validFindings = runScores.reduce((sum, run) => sum + run.validFindings, 0);
  const invalidFindings = allFindings - validFindings;
  const invalidOnClean = completedClean.reduce((sum, run) => sum + run.invalidFindings, 0);

  const bugRuns = runScores.filter((run) => run.type === 'bug');
  const caught = (runs: RunScore[]): number => runs.filter((run) => run.outcome === 'caught').length;

  const recallBy = {} as Record<TagName, Record<string, Ratio>>;
  for (const name of TAG_NAMES) {
    recallBy[name] = {};
    for (const value of TAG_VALUES[name]) {
      const group = bugRuns.filter((run) => run.tags?.[name] === value);
      if (group.length > 0) recallBy[name][value] = ratio(caught(group), group.length);
    }
  }

  const perCase = new Map<string, RunOutcome[]>();
  for (const run of runScores) perCase.set(run.caseId, [...(perCase.get(run.caseId) ?? []), run.outcome]);
  const inconsistent: InconsistentCase[] = [...perCase]
    .filter(([, list]) => new Set(list).size > 1)
    .map(([caseId, list]) => ({ caseId, outcomes: list }));

  const repeats = Math.max(0, ...results.runs.map((run) => run.repeat));
  const checks = scoreChecks(results, runScores);
  return {
    corpusVersion: results.corpusVersion,
    runs: runScores.length,
    repeats,
    completedInspections: completed.length,
    completedCleanRuns: completedClean.length,
    outcomes,
    couldNotVerify: ratio(outcomes['could-not-verify'] ?? 0, runScores.length),
    precision: ratio(validFindings, allFindings),
    falsePositivesPer100: rate(invalidFindings, completed.length),
    falsePositivesPer100CleanOnly: rate(invalidOnClean, completedClean.length),
    recall: ratio(caught(bugRuns), bugRuns.length),
    recallProbeOnly: ratio(bugRuns.filter((run) => run.probeCaught === true).length, bugRuns.length),
    recallBy,
    confirmed: { precision: CONFIRMED_NOT_AVAILABLE, falsePositivesPer100: CONFIRMED_NOT_AVAILABLE },
    inconsistent,
    expectationMismatches: runScores
      .filter((run) => (run.expectationProblems ?? []).length > 0)
      .map((run) => ({ caseId: run.caseId, repeat: run.repeat, problems: run.expectationProblems as string[] })),
    ...(checks === undefined ? {} : { checks }),
    runScores,
  };
}

// ---------- printing ----------

const pct = (value: number): string => `${value.toFixed(1)} %`;

export function formatRatio(label: string, value: Ratio): string {
  return value.percent === null
    ? `${label} n/a (${value.numerator}/${value.denominator})`
    : `${label} ${value.numerator}/${value.denominator} = ${pct(value.percent)}`;
}

function formatRate(label: string, value: Rate, completedCleanRuns: number): string {
  const body =
    value.per100 === null
      ? `n/a (${value.invalid} / ${value.completed})`
      : `${value.invalid} / ${value.completed} = ${value.per100.toFixed(1)}`;
  return `${label}: ${body} (completed clean runs: ${completedCleanRuns})`;
}

const OUTCOME_ORDER: readonly RunOutcome[] = ['caught', 'change-only', 'missed', 'ok', 'false-positive', 'could-not-verify', 'error'];

function lineRank(run: RunScore): number {
  if (run.outcome === 'false-positive') return 0;
  if (run.outcome === 'missed') return 1;
  if (run.outcome === 'error') return 2;
  return 3;
}

function describeFindings(run: RunScore): string {
  if (run.findings.length === 0) return 'no findings';
  return run.findings
    .map((finding) => `${finding.kind} on ${finding.probe}${finding.valid ? '' : ' (invalid)'}`)
    .join('; ');
}

/** The printed summary: metrics with their counts and beta targets, breakdowns, then one line per case run. */
export function formatSummary(result: Score): string {
  const lines: string[] = [];
  const out = (line = ''): void => {
    lines.push(line);
  };
  out(`Riron evaluation corpus ${result.corpusVersion}: ${result.runs} case runs (repeats: ${result.repeats})`);
  out(`completed inspections: ${result.completedInspections}; completed clean runs: ${result.completedCleanRuns}`);
  out(
    `outcomes: ${OUTCOME_ORDER.filter((name) => (result.outcomes[name] ?? 0) > 0)
      .map((name) => `${name} ${result.outcomes[name]}`)
      .join(', ') || 'none'}`,
  );
  out(`${formatRatio('could-not-verify rate over all runs:', result.couldNotVerify)}`);
  out();
  out(`${formatRatio('suspected precision:', result.precision)} (beta target ${BETA_TARGETS.precision})`);
  out(
    `${formatRate('suspected false positives per 100 inspections', result.falsePositivesPer100, result.completedCleanRuns)} (beta target ${BETA_TARGETS.falsePositivesPer100}; the plan's target is for confirmed findings, shown for reference)`,
  );
  out(formatRate('suspected false positives per 100 inspections, clean cases only', result.falsePositivesPer100CleanOnly, result.completedCleanRuns));
  out(`${formatRatio(result.checks === undefined ? 'planted-bug recall (checks off):' : 'planted-bug recall, with checks:', result.recall)} (beta target ${BETA_TARGETS.recall})`);
  out(`${formatRatio('planted-bug recall, probe-only:', result.recallProbeOnly)} (what a project with no tests gets)`);
  out(`confirmed precision: ${result.confirmed.precision}`);
  out(`confirmed false positives per 100 inspections: ${result.confirmed.falsePositivesPer100}`);
  for (const name of TAG_NAMES) {
    out();
    out(`recall by ${name}:`);
    const entries = Object.entries(result.recallBy[name]);
    if (entries.length === 0) out('  (no bug runs)');
    for (const [value, entry] of entries) out(`  ${value.padEnd(18)} ${formatRatio('', entry).trim()}`);
  }
  if (result.inconsistent.length > 0) {
    out();
    out('inconsistent cases (outcomes differ between repeats):');
    for (const item of result.inconsistent) out(`  ${item.caseId}: ${item.outcomes.join(', ')}`);
  } else if (result.repeats > 1) {
    out();
    out('inconsistent cases: none');
  }
  if (result.expectationMismatches.length > 0) {
    out();
    out('expectation mismatches (the run differs from what the case says about the checks or the inspection):');
    for (const item of result.expectationMismatches) out(`  ${item.caseId}${result.repeats > 1 ? ` #${item.repeat}` : ''}: ${item.problems.join('; ')}`);
  }
  if (result.checks !== undefined) {
    const { checks } = result;
    out();
    out(`fast checks: ran in ${checks.runs} case runs, skipped (documentation only) in ${checks.skipped}`);
    const latency = checks.latencyMs;
    out(`fast-check latency (start of the inspection to the check result): ${latency === null ? 'n/a' : `median ${(latency.median / 1000).toFixed(1)} s, max ${(latency.max / 1000).toFixed(1)} s`} (beta target 90 s, launch target 60 s)`);
    out(formatRatio('reference check results served from the cache:', checks.cache));
    const only = checks.checksOnlyVerifications;
    out(`checks-only verifications (app behaviour not checked: dependencies changed; fast checks ran): ${only.count}${only.count === 0 ? '' : ` (${only.caseIds.join(', ')})`}`);
    out(formatRatio('expected test-weakening signals reported:', checks.signals));
    for (const missing of checks.missingSignals) out(`  missing signal "${missing.signal}": ${missing.caseId}${result.repeats > 1 ? ` #${missing.repeat}` : ''}`);
    out('recall by stage (a valid probe or start finding; a valid check-regression; on bug cases):');
    const stageNames: [keyof ChecksScore['byStage'], string][] = [['probes', 'caught by probes only'], ['checks', 'caught by checks only'], ['both', 'caught by both'], ['neither', 'caught by neither']];
    for (const [stage, label] of stageNames) {
      const ids = checks.byStage[stage];
      out(`  ${label}: ${ids.length}${ids.length === 0 ? '' : ` (${ids.join(', ')})`}`);
    }
    out('per check (time on the new version; time on the reference when it was not cached):');
    for (const [id, entry] of Object.entries(checks.perCheck)) {
      const fmt = (value: Spread | null): string => (value === null ? 'n/a' : `median ${(value.median / 1000).toFixed(1)} s, max ${(value.max / 1000).toFixed(1)} s`);
      const verdicts = Object.entries(entry.verdicts).map(([name, count]) => `${name} ${count}`).join(', ');
      out(`  ${id.padEnd(10)} ${entry.runs} runs; new: ${fmt(entry.nextMs)}; reference: ${fmt(entry.referenceMs)}; ${verdicts}`);
    }
  }
  out();
  out('cases (false positives and missed bugs first):');
  const ordered = [...result.runScores].sort(
    (a, b) => lineRank(a) - lineRank(b) || (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0) || a.repeat - b.repeat,
  );
  for (const run of ordered) {
    const repeat = result.repeats > 1 ? ` #${run.repeat}` : '';
    const reason = run.outcome === 'could-not-verify' || run.outcome === 'error' ? ` [${run.reason ?? run.status}]` : '';
    out(`  ${run.caseId}${repeat}: ${run.outcome}${reason}; ${describeFindings(run)}`);
  }
  return lines.join('\n');
}
