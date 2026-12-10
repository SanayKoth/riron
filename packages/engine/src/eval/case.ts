import { SIGNAL_NAMES, TAG_NAMES, TAG_VALUES } from './types.js';
import type { CaseExpect, CaseTags, EvalCase, ExpectedFinding, ExpectedProbe, SignalName } from './types.js';

export class CaseValidationError extends Error {
  override readonly name = 'CaseValidationError';
}

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const EXPECTED_KINDS = ['new-failure', 'new-version-fails-to-start', 'check-regression', 'any'];
const CHECK_NAMES = ['build', 'typecheck', 'lint', 'test'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(object: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new CaseValidationError(`${where}: unknown field "${key}"`);
  }
}

function requireString(object: Record<string, unknown>, key: string, where: string): string {
  const value = object[key];
  if (typeof value !== 'string' || value === '') throw new CaseValidationError(`${where}: ${key} must be a non-empty string`);
  return value;
}

function validateProbe(input: unknown, where: string): ExpectedProbe {
  if (!isPlainObject(input)) throw new CaseValidationError(`${where}: probe must be an object`);
  if (input.kind === 'http') {
    checkKeys(input, ['kind', 'method', 'path'], `${where}.probe`);
    const method = requireString(input, 'method', `${where}.probe`);
    if (!HTTP_METHODS.includes(method)) throw new CaseValidationError(`${where}.probe: method must be one of ${HTTP_METHODS.join(', ')}`);
    const path = requireString(input, 'path', `${where}.probe`);
    if (!path.startsWith('/')) throw new CaseValidationError(`${where}.probe: path must start with "/"`);
    return { kind: 'http', method, path };
  }
  if (input.kind === 'cli') {
    checkKeys(input, ['kind', 'bin', 'args'], `${where}.probe`);
    const bin = requireString(input, 'bin', `${where}.probe`);
    const args = input.args;
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new CaseValidationError(`${where}.probe: args must be an array of strings`);
    }
    return { kind: 'cli', bin, args: args as string[] };
  }
  throw new CaseValidationError(`${where}.probe: kind must be "http" or "cli"`);
}

function validateFinding(input: unknown, where: string): ExpectedFinding {
  if (!isPlainObject(input)) throw new CaseValidationError(`${where}: must be an object`);
  checkKeys(input, ['kind', 'probe', 'note', 'check', 'test'], where);
  const kind = input.kind;
  if (typeof kind !== 'string' || !EXPECTED_KINDS.includes(kind)) {
    throw new CaseValidationError(`${where}: kind must be one of ${EXPECTED_KINDS.join(', ')}`);
  }
  const out: ExpectedFinding = { kind: kind as ExpectedFinding['kind'] };
  if (kind === 'new-version-fails-to-start' || kind === 'check-regression') {
    if (input.probe !== undefined) throw new CaseValidationError(`${where}: "${kind}" has no probe`);
  } else {
    if (input.probe === undefined) throw new CaseValidationError(`${where}: kind "${kind}" needs a probe`);
    out.probe = validateProbe(input.probe, where);
  }
  if (input.check !== undefined) {
    if (kind !== 'check-regression') throw new CaseValidationError(`${where}: "check" only goes with kind "check-regression"`);
    if (typeof input.check !== 'string' || !CHECK_NAMES.includes(input.check)) {
      throw new CaseValidationError(`${where}: check must be one of ${CHECK_NAMES.join(', ')}`);
    }
    out.check = input.check;
  }
  if (input.test !== undefined) {
    if (kind !== 'check-regression' || out.check !== 'test') {
      throw new CaseValidationError(`${where}: "test" only goes with kind "check-regression" and check "test"`);
    }
    if (typeof input.test !== 'string' || input.test === '') throw new CaseValidationError(`${where}: test must be a non-empty string`);
    out.test = input.test;
  }
  if (input.note !== undefined) {
    if (typeof input.note !== 'string') throw new CaseValidationError(`${where}: note must be a string`);
    out.note = input.note;
  }
  return out;
}

function validateFindingList(input: unknown, where: string): ExpectedFinding[] {
  if (!Array.isArray(input)) throw new CaseValidationError(`${where} must be an array`);
  return input.map((entry, index) => validateFinding(entry, `${where}[${index}]`));
}

function validateTags(input: unknown, where: string): CaseTags {
  if (!isPlainObject(input)) throw new CaseValidationError(`${where}: tags must be an object with ${TAG_NAMES.join(', ')}`);
  checkKeys(input, TAG_NAMES, `${where}.tags`);
  const out: Record<string, string> = {};
  for (const name of TAG_NAMES) {
    const value = input[name];
    const allowed: readonly string[] = TAG_VALUES[name];
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw new CaseValidationError(`${where}.tags.${name} must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)})`);
    }
    out[name] = value;
  }
  return out as unknown as CaseTags;
}

const ID_PATTERN = /^([a-z0-9][a-z0-9-]*)\/((?:bug|clean)-[a-z0-9-]+)$/;

/** The parts of a case id: `todo-api/bug-x` is app `todo-api`, folder `bug-x`. Null when malformed. */
export function parseCaseId(id: string): { app: string; folder: string } | null {
  const match = ID_PATTERN.exec(id);
  return match === null ? null : { app: match[1] as string, folder: match[2] as string };
}

/** Strict: unknown fields are rejected. Throws CaseValidationError. */
export function validateCase(input: unknown): EvalCase {
  if (!isPlainObject(input)) throw new CaseValidationError('case must be a JSON object');
  const label = typeof input.id === 'string' ? input.id : 'case';
  checkKeys(input, ['id', 'app', 'type', 'description', 'expect', 'tags', 'dependencyChange'], label);
  const id = requireString(input, 'id', label);
  const parts = parseCaseId(id);
  if (parts === null) throw new CaseValidationError(`${label}: id must look like "<app>/bug-<name>" or "<app>/clean-<name>"`);
  const app = requireString(input, 'app', label);
  if (app !== parts.app) throw new CaseValidationError(`${label}: app "${app}" does not match the id`);
  const type = input.type;
  if (type !== 'bug' && type !== 'clean') throw new CaseValidationError(`${label}: type must be "bug" or "clean"`);
  if (!parts.folder.startsWith(`${type}-`)) throw new CaseValidationError(`${label}: folder name must start with "${type}-"`);
  const description = requireString(input, 'description', label);
  const dependencyChange = input.dependencyChange;
  if (dependencyChange !== undefined && dependencyChange !== 'installed' && dependencyChange !== 'not-installed') {
    throw new CaseValidationError(`${label}: dependencyChange must be "installed" or "not-installed"`);
  }
  const extra: Pick<EvalCase, 'dependencyChange'> = dependencyChange === undefined ? {} : { dependencyChange };

  const expectInput = input.expect;
  if (!isPlainObject(expectInput)) throw new CaseValidationError(`${label}: expect must be an object`);
  checkKeys(expectInput, ['outcome', 'findings', 'alsoValid', 'signals', 'checks'], `${label}.expect`);
  const expect: CaseExpect = { outcome: 'no-finding' };
  if (expectInput.signals !== undefined) {
    const signals = expectInput.signals;
    if (!Array.isArray(signals) || signals.length === 0 || signals.some((name) => typeof name !== 'string' || !(SIGNAL_NAMES as readonly string[]).includes(name))) {
      throw new CaseValidationError(`${label}.expect.signals must be a non-empty array of: ${SIGNAL_NAMES.join(', ')}`);
    }
    if (new Set(signals).size !== signals.length) throw new CaseValidationError(`${label}.expect.signals has a duplicate`);
    expect.signals = signals as SignalName[];
  }

  if (expectInput.checks !== undefined) {
    const checks = expectInput.checks;
    if (!isPlainObject(checks)) throw new CaseValidationError(`${label}.expect.checks must be an object`);
    checkKeys(checks, ['status'], `${label}.expect.checks`);
    if (checks.status !== 'ran' && checks.status !== 'could-not-verify' && checks.status !== 'skipped') {
      throw new CaseValidationError(`${label}.expect.checks.status must be "ran", "could-not-verify" or "skipped"`);
    }
    expect.checks = { status: checks.status };
  }

  if (type === 'bug') {
    if (expectInput.outcome !== 'finding') throw new CaseValidationError(`${label}: a bug must have expect.outcome "finding"`);
    expect.outcome = 'finding';
    expect.findings = validateFindingList(expectInput.findings, `${label}.expect.findings`);
    if (expect.findings.length === 0) throw new CaseValidationError(`${label}: a bug needs at least one expected finding`);
    if (expectInput.alsoValid !== undefined) {
      expect.alsoValid =
        expectInput.alsoValid === 'any' ? 'any' : validateFindingList(expectInput.alsoValid, `${label}.expect.alsoValid`);
    }
    return { id, app, type, description, expect, tags: validateTags(input.tags, label), ...extra };
  }

  if (expectInput.outcome !== 'no-finding' && expectInput.outcome !== 'could-not-verify') {
    throw new CaseValidationError(`${label}: a clean case must have expect.outcome "no-finding" or "could-not-verify"`);
  }
  expect.outcome = expectInput.outcome;
  if (expectInput.outcome === 'could-not-verify' && expect.checks === undefined) {
    throw new CaseValidationError(`${label}: expect.outcome "could-not-verify" needs expect.checks (which status the fast checks must have)`);
  }
  for (const key of ['findings', 'alsoValid'] as const) {
    const value = expectInput[key];
    if (value !== undefined && !(Array.isArray(value) && value.length === 0)) {
      throw new CaseValidationError(`${label}: a clean case must not have expect.${key}`);
    }
  }
  if (input.tags !== undefined) throw new CaseValidationError(`${label}: a clean case must not have tags`);
  return { id, app, type, description, expect, ...extra };
}
