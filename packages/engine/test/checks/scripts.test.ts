import { describe, expect, it } from 'vitest';
import { detectChecks, parseSimpleCommand } from '../../src/checks/scripts.js';
import { makeTempDir } from '../helpers/git.js';
import { writeFiles } from '../helpers/run.js';

function project(files: Record<string, string>): string {
  const dir = makeTempDir('riron-scripts-');
  writeFiles(dir, files);
  return dir;
}
const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}): string => JSON.stringify({ name: 'x', scripts, ...extra });

describe('detectChecks', () => {
  it('finds the four checks by name, in the spec order of names', () => {
    const found = detectChecks(project({ 'package.json': pkg({ build: 'tsc', typecheck: 'tsc --noEmit', lint: 'eslint .', test: 'node --test' }) }));
    expect(Object.keys(found.checks)).toEqual(['build', 'typecheck', 'lint', 'test']);
    expect(found.checks.test).toEqual({ id: 'test', scriptName: 'test', scriptText: 'node --test' });
  });

  it.each(['typecheck', 'type-check', 'tsc', 'check-types'])('accepts %s as the typecheck script', (name) => {
    expect(detectChecks(project({ 'package.json': pkg({ [name]: 'tsc --noEmit' }) })).checks.typecheck?.scriptName).toBe(name);
  });

  it('the first matching name wins', () => {
    const found = detectChecks(project({ 'package.json': pkg({ tsc: 'a', 'check-types': 'b', 'type-check': 'c' }) }));
    expect(found.checks.typecheck?.scriptName).toBe('type-check');
  });

  it('a missing script is absent: not an entry', () => {
    const found = detectChecks(project({ 'package.json': pkg({ build: 'tsc' }) }));
    expect(found.checks.lint).toBeUndefined();
    expect(found.checks.test).toBeUndefined();
  });

  it("skips npm's default test script", () => {
    const found = detectChecks(project({ 'package.json': pkg({ test: 'echo "Error: no test specified" && exit 1' }) }));
    expect(found.checks.test).toBeUndefined();
  });

  it('no package.json, or one that cannot be read, has no checks', () => {
    expect(detectChecks(project({ 'a.txt': 'x' })).checks).toEqual({});
    const broken = detectChecks(project({ 'package.json': '{nope' }));
    expect(broken.checks).toEqual({});
    expect(broken.warnings[0]).toContain('package.json could not be read');
  });

  it('chooses the package manager from the lockfile, npm without one', () => {
    expect(detectChecks(project({ 'package.json': pkg({}), 'pnpm-lock.yaml': '' })).packageManager).toBe('pnpm');
    expect(detectChecks(project({ 'package.json': pkg({}), 'yarn.lock': '' })).packageManager).toBe('yarn');
    expect(detectChecks(project({ 'package.json': pkg({}), 'bun.lock': '' })).packageManager).toBe('bun');
    expect(detectChecks(project({ 'package.json': pkg({}), 'package-lock.json': '{}' })).packageManager).toBe('npm');
    expect(detectChecks(project({ 'package.json': pkg({}) })).packageManager).toBe('npm');
  });

  it('detects Vitest and Jest from the script and the dependencies', () => {
    const vitest = detectChecks(project({ 'package.json': pkg({ test: 'vitest run --exclude "a b"' }, { devDependencies: { vitest: '1.0.0' } }) }));
    expect(vitest.testCommand).toEqual({ runner: 'vitest', args: ['run', '--exclude', 'a b'] });
    const jest = detectChecks(project({ 'package.json': pkg({ test: 'jest --ci' }, { dependencies: { jest: '29.0.0' } }) }));
    expect(jest.testCommand).toEqual({ runner: 'jest', args: ['--ci'] });
  });

  it('compares by exit status only when the runner is not a plain command or not a dependency', () => {
    const chained = detectChecks(project({ 'package.json': pkg({ test: 'pnpm run a && vitest run' }, { devDependencies: { vitest: '1.0.0' } }) }));
    expect(chained.testCommand).toBeNull();
    expect(chained.testNote).toContain('exit status only');
    const noDependency = detectChecks(project({ 'package.json': pkg({ test: 'vitest run' }) }));
    expect(noDependency.testCommand).toBeNull();
    expect(detectChecks(project({ 'package.json': pkg({ test: 'node --test' }) })).testCommand).toBeNull();
  });
});

describe('parseSimpleCommand', () => {
  it('splits words and understands quotes', () => {
    expect(parseSimpleCommand("vitest run --reporter='a b' x")).toEqual(['vitest', 'run', '--reporter=a b', 'x']);
  });

  it.each(['a && b', 'a | b', 'a; b', 'a > out', 'a $(b)', 'a `b`', 'NODE_ENV=test vitest', 'a "$X"', 'a \\ b', 'a *', 'a\nb', '"open'])('refuses shell syntax: %s', (text) => {
    expect(parseSimpleCommand(text)).toBeNull();
  });
});
