import { describe, expect, it } from 'vitest';
import { suggestNodeRecipe, validateRecipe } from '../../src/run/index.js';
import { makeTempDir } from '../helpers/git.js';
import { writeFiles } from '../helpers/run.js';

const good = { command: ['npm', 'run', 'dev'], ready: { kind: 'http' } };

describe('validateRecipe', () => {
  it('accepts a minimal and a full recipe', () => {
    expect(validateRecipe(good)).toEqual(good);
    const full = {
      command: ['node', 'server.js'],
      cwd: 'apps/web',
      env: { A: 'b' },
      portEnv: 'APP_PORT',
      ready: { kind: 'log', pattern: 'listening on \\d+' },
      startTimeoutMs: 5000,
      maxRunMs: 60000,
      memoryLimitMb: 512,
    };
    expect(validateRecipe(full)).toEqual(full);
    expect(validateRecipe({ ...good, ready: { kind: 'http', path: '/health' } }).ready).toEqual({ kind: 'http', path: '/health' });
  });

  const bad: Array<[string, unknown, RegExp]> = [
    ['a non-object', 'npm run dev', /expected a JSON object/],
    ['an empty command', { ...good, command: [] }, /command must be a non-empty array/],
    ['a missing command', { ready: good.ready }, /command must be a non-empty array/],
    ['a non-string argument', { ...good, command: ['npm', 3] }, /command\[1\] must be a string/],
    ['an empty program name', { ...good, command: [''] }, /command\[0\] must not be empty/],
    ['an absolute cwd', { ...good, cwd: '/etc' }, /cwd must stay inside/],
    ['a cwd with ..', { ...good, cwd: '../other' }, /cwd must stay inside/],
    ['a cwd that climbs out later', { ...good, cwd: 'a/../../b' }, /cwd must stay inside/],
    ['an unknown ready.kind', { ...good, ready: { kind: 'tcp' } }, /ready.kind must be/],
    ['a missing ready', { command: ['x'] }, /ready must be an object/],
    ['an empty log pattern', { ...good, ready: { kind: 'log', pattern: '' } }, /ready.pattern/],
    ['an invalid log pattern', { ...good, ready: { kind: 'log', pattern: '(' } }, /not a valid regular expression/],
    ['an http path without a slash', { ...good, ready: { kind: 'http', path: 'x' } }, /ready.path/],
    ['startTimeoutMs of 0', { ...good, startTimeoutMs: 0 }, /startTimeoutMs must be a positive number/],
    ['a negative maxRunMs', { ...good, maxRunMs: -5 }, /maxRunMs must be a positive number/],
    ['a non-numeric memoryLimitMb', { ...good, memoryLimitMb: '2048' }, /memoryLimitMb must be a positive number/],
    ['a non-string env value', { ...good, env: { A: 1 } }, /env.A must be a string/],
    ['a bad portEnv', { ...good, portEnv: 'not a name' }, /portEnv/],
    ['an unknown field', { ...good, startTimeout: 5 }, /unknown field "startTimeout"/],
  ];
  it.each(bad)('rejects %s', (_name, input, message) => {
    expect(() => validateRecipe(input)).toThrow(message);
  });
});

describe('suggestNodeRecipe', () => {
  const project = (files: Record<string, string>) => {
    const dir = makeTempDir('riron-suggest-');
    writeFiles(dir, files);
    return dir;
  };
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: 'x', scripts });

  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
  ])('uses the package manager that matches %s', (lockfile, manager) => {
    const { recipe, reasons } = suggestNodeRecipe(project({ 'package.json': pkg({ dev: 'node x.js' }), [lockfile]: '' }));
    expect(recipe).toEqual({ command: [manager, 'run', 'dev'], ready: { kind: 'http' } });
    expect(reasons.join('\n')).toContain(lockfile);
  });

  it('falls back to npm without a lockfile', () => {
    const { recipe, reasons } = suggestNodeRecipe(project({ 'package.json': pkg({ dev: 'node x.js' }) }));
    expect(recipe?.command).toEqual(['npm', 'run', 'dev']);
    expect(reasons.join('\n')).toContain('no lockfile');
  });

  it('prefers dev over start over serve', () => {
    const all = pkg({ serve: 'a', start: 'b', dev: 'c' });
    expect(suggestNodeRecipe(project({ 'package.json': all })).recipe?.command).toEqual(['npm', 'run', 'dev']);
    expect(suggestNodeRecipe(project({ 'package.json': pkg({ serve: 'a', start: 'b' }) })).recipe?.command).toEqual(['npm', 'run', 'start']);
    expect(suggestNodeRecipe(project({ 'package.json': pkg({ serve: 'a' }) })).recipe?.command).toEqual(['npm', 'run', 'serve']);
  });

  it('returns null with a reason when no script fits or package.json is unusable', () => {
    const noScript = suggestNodeRecipe(project({ 'package.json': pkg({ build: 'tsc', test: 'vitest' }) }));
    expect(noScript.recipe).toBeNull();
    expect(noScript.reasons.join('\n')).toMatch(/no "dev", "start", "serve" script/);

    const missing = suggestNodeRecipe(project({ 'README.md': '' }));
    expect(missing.recipe).toBeNull();
    expect(missing.reasons[0]).toMatch(/no package.json/);

    const broken = suggestNodeRecipe(project({ 'package.json': '{nope' }));
    expect(broken.recipe).toBeNull();
    expect(broken.reasons[0]).toMatch(/could not be parsed/);
  });

  it('only reads: the suggested recipe passes validateRecipe', () => {
    const { recipe } = suggestNodeRecipe(project({ 'package.json': pkg({ dev: 'node x.js' }) }));
    expect(() => validateRecipe(recipe)).not.toThrow();
  });
});

describe('the checks time limits of a recipe (Task 7)', () => {
  it('accepts each limit up to 30 minutes', () => {
    const recipe = { ...good, checks: { build: 1, typecheck: 60_000, lint: 600_000, test: 1_800_000 } };
    expect(validateRecipe(recipe)).toEqual(recipe);
    expect(validateRecipe({ ...good, checks: {} })).toEqual({ ...good, checks: {} });
  });

  it('rejects a limit over 30 minutes, a non-positive or non-numeric one, an unknown check and a non-object', () => {
    expect(() => validateRecipe({ ...good, checks: { test: 1_800_001 } })).toThrow(/checks\.test must be at most 1800000 ms \(30 minutes\)/);
    expect(() => validateRecipe({ ...good, checks: { build: 3_600_000 } })).toThrow(/checks\.build/);
    expect(() => validateRecipe({ ...good, checks: { lint: 0 } })).toThrow(/checks\.lint must be a positive number/);
    expect(() => validateRecipe({ ...good, checks: { lint: '5m' } })).toThrow(/checks\.lint/);
    expect(() => validateRecipe({ ...good, checks: { deploy: 1000 } })).toThrow(/unknown field "checks\.deploy"/);
    expect(() => validateRecipe({ ...good, checks: [] })).toThrow(/checks must be an object/);
  });

  it('startTimeoutMs and maxRunMs stay unbounded', () => {
    expect(() => validateRecipe({ ...good, startTimeoutMs: 10 ** 9, maxRunMs: 10 ** 12 })).not.toThrow();
  });
});
