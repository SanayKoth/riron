import type { FoundIn } from './discover.js';
import { describeProbe } from './format.js';
import type { Probe } from './format.js';
import type { Observation, RunIdentity } from './run.js';

export type Verdict =
  | 'same'
  | 'changed'
  | 'new-failure'
  | 'fixed-or-changed-failure'
  | 'existing-failure'
  | 'noisy'
  | 'only-in-new'
  | 'only-in-reference'
  /** The probe was not run (the new version's app ended and could not be restarted). Never a finding; neither `same` nor a difference. */
  | 'not-run';

export const VERDICTS: readonly Verdict[] = [
  'same',
  'changed',
  'new-failure',
  'fixed-or-changed-failure',
  'existing-failure',
  'noisy',
  'only-in-new',
  'only-in-reference',
  'not-run',
];

export interface Difference {
  /** `status`, `content-type`, `location`, `body`, `json:$.path`, `exit`, `signal`, `stdout`, `stderr` or `error`. */
  field: string;
  reference: string;
  next: string;
}

export interface ProbeNoise {
  probeId: string;
  /** Whole fields that differ between the two reference runs and are ignored. */
  fields: string[];
  /** JSON paths whose value differs between the reference runs. */
  noisyPaths: string[];
  /** JSON array paths whose items are the same but in a different order. */
  unorderedPaths: string[];
}

export interface ProbeResult {
  probeId: string;
  verdict: Verdict;
  details: {
    differences?: Difference[];
    evidence?: string;
    reference?: string;
    next?: string;
    note?: string;
    noisyFields?: string[];
    /** Last log lines of the new version during this probe. */
    log?: string[];
    /** The first line of the new version's log during this probe that looks like an error. Evidence only. */
    firstErrorLine?: string;
  };
}

export const MAX_DIFF_VALUE_CHARS = 200;

// ---------- normalization ----------

const MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const RFC_1123 = new RegExp(`\\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \\d{1,2} (?:${MONTHS}) \\d{4} \\d{2}:\\d{2}:\\d{2} GMT\\b`, 'g');
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|\d{8}T\d{6}(?:\.\d+)?Z/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_RUN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g;
const EPOCH_MS = /(?<![\d.])\d{13}(?![\d])/g;

/**
 * A long run is volatile only when it looks random: pure hex (at least one digit and one letter),
 * or base64url with at least one uppercase letter, one lowercase letter and one digit. Readable
 * slugs such as `my-first-blog-post-2024-final` stay as they are, because masking too much hides
 * real changes, while masking too little is caught by the two reference runs (the field becomes
 * noise, or the probe `noisy`). Known consequence: an all-lowercase random id such as a cuid
 * (`clh3am8xk0000qwer1234abcd`) is not masked; a value that differs between the reference runs
 * is learned as noise.
 */
function isVolatileRun(run: string): boolean {
  const hasDigit = /\d/.test(run);
  if (/^[0-9a-fA-F]+$/.test(run)) return hasDigit && /[a-fA-F]/.test(run);
  return hasDigit && /[A-Z]/.test(run) && /[a-z]/.test(run);
}

/**
 * Replaces values that change on every run: RFC 1123 dates, ISO 8601 timestamps, UUIDs, hex or
 * base64url tokens of 24+ characters (see `isVolatileRun`), and 13-digit epoch-millisecond
 * numbers. A long plain word, slug or identifier is never replaced.
 */
export function replaceVolatile(text: string): string {
  return text
    .replace(RFC_1123, '<date>')
    .replace(ISO_TIMESTAMP, '<timestamp>')
    .replace(UUID, '<uuid>')
    .replace(LONG_RUN, (run) => (isVolatileRun(run) ? '<token>' : run))
    .replace(EPOCH_MS, '<epoch-ms>');
}

function replacerFor(run: RunIdentity): (text: string) => string {
  const dirs = new Set<string>();
  for (const dir of [run.appRoot, run.runDir, run.realAppRoot, run.realRunDir]) {
    if (dir === undefined || dir === '') continue;
    dirs.add(dir);
    dirs.add(dir.replace(/\\/g, '/'));
  }
  const sorted = [...dirs].sort((a, b) => b.length - a.length); // longest match first
  const origin = new RegExp(`(?:http:\\/\\/)?(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${run.port}(?!\\d)`, 'g');
  return (text) => {
    let out = text;
    for (const dir of sorted) out = out.split(dir).join('<rundir>');
    return out.replace(origin, '<origin>');
  };
}

function normalizeJsonValue(value: unknown, text: (s: string) => string): unknown {
  if (typeof value === 'string') return text(value);
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) >= 1e12 && Math.abs(value) < 1e13 ? '<epoch-ms>' : value;
  if (Array.isArray(value)) return value.map((item) => normalizeJsonValue(item, text));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeJsonValue(child, text)]));
  }
  return value;
}

/**
 * Replaces this run's own values (folders, origin) and then the volatile tokens, in the body,
 * the JSON string values, the `location` header, CLI output and captured log lines, so that two
 * runs of the same code differ only by what really differs. A bare port number is never replaced.
 */
export function normalize(observation: Observation, run: RunIdentity): Observation {
  const own = replacerFor(run);
  const text = (value: string): string => replaceVolatile(own(value)).replace(/\r\n/g, '\n');
  const out: Observation = { ...observation, log: observation.log.map(text) };
  if (observation.firstErrorLine !== undefined) out.firstErrorLine = text(observation.firstErrorLine);
  if (observation.body !== undefined) out.body = text(observation.body);
  if (observation.json !== undefined) out.json = normalizeJsonValue(observation.json, text);
  if (observation.headers?.location !== undefined) out.headers = { ...observation.headers, location: text(observation.headers.location) };
  if (observation.stdout !== undefined) out.stdout = text(observation.stdout);
  if (observation.stderr !== undefined) out.stderr = text(observation.stderr);
  return out;
}

// ---------- JSON helpers ----------

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function sameMultiset(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = (items: unknown[]) => items.map(canonical).sort();
  const left = sorted(a);
  const right = sorted(b);
  return left.every((item, i) => item === right[i]);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function show(value: unknown): string {
  const text = value === undefined ? '<missing>' : typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > MAX_DIFF_VALUE_CHARS ? `${text.slice(0, MAX_DIFF_VALUE_CHARS)}...` : text;
}

function learnJson(a: unknown, b: unknown, path: string, noisy: string[], unordered: string[]): void {
  if (canonical(a) === canonical(b)) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (sameMultiset(a, b)) unordered.push(path);
    else if (a.length === b.length) a.forEach((item, i) => learnJson(item, b[i], `${path}[${i}]`, noisy, unordered));
    else noisy.push(path);
  } else if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (key in a && key in b) learnJson(a[key], b[key], childPath(path, key), noisy, unordered);
      else noisy.push(childPath(path, key));
    }
  } else {
    noisy.push(path);
  }
}

function diffJson(a: unknown, b: unknown, path: string, noise: ProbeNoise, out: Difference[]): void {
  if (noise.noisyPaths.includes(path)) return;
  if (noise.unorderedPaths.includes(path) && Array.isArray(a) && Array.isArray(b)) {
    if (!sameMultiset(a, b)) out.push({ field: `json:${path}`, reference: show(a), next: show(b) });
    return;
  }
  if (canonical(a) === canonical(b)) return;
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    a.forEach((item, i) => diffJson(item, b[i], `${path}[${i}]`, noise, out));
  } else if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      diffJson(a[key], b[key], childPath(path, key), noise, out);
    }
  } else {
    out.push({ field: `json:${path}`, reference: show(a), next: show(b) });
  }
}

// ---------- noise ----------

const baseType = (observation: Observation): string | undefined =>
  observation.headers?.['content-type']?.split(';')[0]?.trim().toLowerCase();

/** Which failure an observation is, or null when it is not a failure. */
export function failureClass(observation: Observation): string | null {
  if (observation.error === 'timeout' || observation.error === 'connection' || observation.error === 'app-ended') {
    return observation.kind === 'cli' && observation.error === 'timeout' ? 'timeout' : `error:${observation.error}`;
  }
  if (observation.kind === 'http') {
    return observation.status !== undefined && observation.status >= 500 ? `status:${observation.status}` : null;
  }
  if (observation.signal !== null && observation.signal !== undefined) return `signal:${observation.signal}`;
  if (observation.exitCode !== null && observation.exitCode !== undefined && observation.exitCode !== 0) {
    return `exit:${observation.exitCode}`;
  }
  return null;
}

const SAME_TEXT = (a: string | undefined, b: string | undefined): boolean => (a ?? '') === (b ?? '');

/** What differs between the two (already normalized) reference observations. */
export function learnNoise(a: Observation, b: Observation): ProbeNoise {
  const noise: ProbeNoise = { probeId: a.probeId, fields: [], noisyPaths: [], unorderedPaths: [] };
  if (a.kind === 'http') {
    if (a.status !== b.status || (a.error ?? null) !== (b.error ?? null)) noise.fields.push('status');
    if (baseType(a) !== baseType(b)) noise.fields.push('content-type');
    if (!SAME_TEXT(a.headers?.location, b.headers?.location)) noise.fields.push('location');
    if (a.json !== undefined && b.json !== undefined) {
      learnJson(a.json, b.json, '$', noise.noisyPaths, noise.unorderedPaths);
    } else if (!SAME_TEXT(a.body, b.body)) {
      noise.fields.push('body');
    }
  } else {
    if ((a.error ?? null) !== (b.error ?? null)) noise.fields.push('error');
    if ((a.exitCode ?? null) !== (b.exitCode ?? null)) noise.fields.push('exit');
    if ((a.signal ?? null) !== (b.signal ?? null)) noise.fields.push('signal');
    if (!SAME_TEXT(a.stdout, b.stdout)) noise.fields.push('stdout');
    if (!SAME_TEXT(a.stderr, b.stderr)) noise.fields.push('stderr');
  }
  return noise;
}

// ---------- comparison ----------

function differences(a: Observation, n: Observation, noise: ProbeNoise): Difference[] {
  const out: Difference[] = [];
  const noisy = (field: string): boolean => noise.fields.includes(field);
  const push = (field: string, reference: unknown, next: unknown): void => {
    out.push({ field, reference: show(reference), next: show(next) });
  };
  if (a.kind === 'http') {
    if (!noisy('status') && a.status !== n.status) push('status', a.status, n.status);
    if (!noisy('content-type') && baseType(a) !== baseType(n)) push('content-type', baseType(a), baseType(n));
    if (!noisy('location') && !SAME_TEXT(a.headers?.location, n.headers?.location)) {
      push('location', a.headers?.location, n.headers?.location);
    }
    if (a.json !== undefined && n.json !== undefined) diffJson(a.json, n.json, '$', noise, out);
    else if (a.json !== undefined || n.json !== undefined) push('body', a.body, n.body);
    else if (!noisy('body') && !SAME_TEXT(a.body, n.body)) push('body', a.body, n.body);
  } else {
    if (!noisy('error') && (a.error ?? null) !== (n.error ?? null)) push('error', a.error, n.error);
    if (!noisy('exit') && (a.exitCode ?? null) !== (n.exitCode ?? null)) push('exit', a.exitCode, n.exitCode);
    if (!noisy('signal') && (a.signal ?? null) !== (n.signal ?? null)) push('signal', a.signal, n.signal);
    if (!noisy('stdout') && !SAME_TEXT(a.stdout, n.stdout)) push('stdout', a.stdout, n.stdout);
    if (!noisy('stderr') && !SAME_TEXT(a.stderr, n.stderr)) push('stderr', a.stderr, n.stderr);
  }
  return out;
}

/** A short description of what an observation was, for evidence. */
export function summarize(observation: Observation): string {
  if (observation.kind === 'http') {
    if (observation.error !== undefined) return `${observation.error}${observation.errorMessage === undefined ? '' : ` (${observation.errorMessage})`}`;
    return `status ${observation.status}`;
  }
  if (observation.error !== undefined && observation.error !== 'timeout') return observation.error;
  const parts = [`exit code ${observation.exitCode ?? 'none'}`];
  if (observation.signal) parts.push(`signal ${observation.signal}`);
  if (observation.error === 'timeout') parts.push('timed out');
  return parts.join(', ');
}

export interface RunData {
  run: RunIdentity;
  observations: Observation[];
}

/**
 * Probes that ran after the new version's app was restarted. `next` is the restarted new app;
 * `reference` is a fresh reference app that ran the same probes from the same starting state.
 * Those probes are compared with each other, not with reference run A, which carried the state
 * of every earlier probe.
 */
export interface RestartSegment {
  reference: RunData;
  next: RunData;
}

export interface CompareOptions {
  /** Probes that were not run, with the reason. They get the verdict `not-run`. */
  notRun?: Readonly<Record<string, string>>;
  /** Runs after a restart of the new version (see `RestartSegment`). */
  restarts?: readonly RestartSegment[];
  /** Where each generated probe's target was discovered. Probes not listed are compared plainly. */
  origins?: Readonly<Record<string, FoundIn>>;
  /** For readable evidence. */
  probes?: readonly Probe[];
}

export interface CompareResult {
  results: ProbeResult[];
  noise: ProbeNoise[];
}

function missing(probeId: string, kind: 'http' | 'cli'): Observation {
  return { probeId, kind, durationMs: 0, log: [], error: 'app-ended', errorMessage: 'no observation was recorded' };
}

/**
 * Compares the new run with reference run A, ignoring what differs between reference runs A and
 * B. Durations are never compared, except for timeouts.
 */
export function compareRun(refA: RunData, refB: RunData, next: RunData, options: CompareOptions = {}): CompareResult {
  const index = (run: RunData) => new Map(run.observations.map((o) => [o.probeId, normalize(o, run.run)]));
  const a = index(refA);
  const b = index(refB);
  const n = index(next);
  // A probe that ran after a restart: both sides come from the restart's own runs.
  const restartedReference = new Map<string, Observation>();
  for (const segment of options.restarts ?? []) {
    for (const [id, observation] of index(segment.reference)) restartedReference.set(id, observation);
    for (const [id, observation] of index(segment.next)) n.set(id, observation);
  }
  const probes = new Map((options.probes ?? []).map((probe) => [probe.id, probe]));
  const results: ProbeResult[] = [];
  const noiseList: ProbeNoise[] = [];

  for (const first of refA.observations) {
    const id = first.probeId;
    const ra = a.get(id) as Observation;
    const rb = b.get(id) ?? missing(id, ra.kind);
    const rn = n.get(id) ?? missing(id, ra.kind);
    // Noise always comes from the two uninterrupted reference runs; what the new version is compared with may be the restarted reference.
    const reference = restartedReference.get(id) ?? ra;
    const noise = learnNoise(ra, rb);
    if (noise.fields.length > 0 || noise.noisyPaths.length > 0 || noise.unorderedPaths.length > 0) noiseList.push(noise);
    const label = probes.has(id) ? describeProbe(probes.get(id) as Probe) : id;
    const push = (verdict: Verdict, details: ProbeResult['details'] = {}): void => {
      results.push({ probeId: id, verdict, details });
    };

    const notRunReason = options.notRun?.[id];
    if (notRunReason !== undefined) {
      push('not-run', { note: notRunReason });
      continue;
    }
    const decisive = ['status', 'error', 'exit', 'signal'].filter((field) => noise.fields.includes(field));
    if (decisive.length > 0) {
      push('noisy', { noisyFields: noise.fields, note: `the reference runs disagree (${decisive.join(', ')}), so this probe cannot be judged` });
      continue;
    }
    const refFailure = failureClass(reference);
    const newFailure = failureClass(rn);
    if (newFailure !== null && refFailure === null) {
      push('new-failure', {
        evidence: `${label}: ${summarize(rn)} in the new version; ${summarize(reference)} in the reference`,
        reference: summarize(reference),
        next: summarize(rn),
        log: rn.log,
        ...(rn.firstErrorLine === undefined ? {} : { firstErrorLine: rn.firstErrorLine }),
      });
      continue;
    }
    const origin = options.origins?.[id];
    if (origin === 'new') {
      push('only-in-new', { note: 'the route exists only in the new version', reference: summarize(reference), next: summarize(rn) });
      continue;
    }
    if (origin === 'reference') {
      push('only-in-reference', { note: 'the route exists only in the reference', reference: summarize(reference), next: summarize(rn) });
      continue;
    }
    if (refFailure !== null && newFailure === null) {
      push('fixed-or-changed-failure', { reference: summarize(reference), next: summarize(rn) });
      continue;
    }
    if (refFailure !== null && newFailure !== null) {
      if (refFailure === newFailure) push('existing-failure', { reference: summarize(reference), next: summarize(rn) });
      else push('changed', { differences: [{ field: 'failure', reference: summarize(reference), next: summarize(rn) }] });
      continue;
    }
    const diffs = differences(reference, rn, noise);
    if (diffs.length === 0) push('same');
    else push('changed', { differences: diffs });
  }
  return { results, noise: noiseList };
}
