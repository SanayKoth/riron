import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CaseRun, RunResults } from '../../src/eval/types.js';
import { makeTempDir } from '../helpers/git.js';

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function runCli(args: string[], home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/eval.ts', ...args], {
    cwd: engineDir,
    env: { PATH: process.env.PATH, RIRON_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

const run = (caseId: string, status: CaseRun['status'], findings: CaseRun['findings'] = []): CaseRun => ({
  caseId,
  repeat: 1,
  status,
  findings,
  verdicts: [],
  timing: { totalMs: 1, setupMs: 1, diffMs: 1 },
  errors: [],
});

/** Synthetic results over real case ids: 1 caught, 1 could-not-verify bug, 1 ok clean, 1 false-positive clean. */
function writeResults(): string {
  const results: RunResults = {
    corpusVersion: 'v0',
    engineCommit: 'abc',
    node: 'v24',
    startedAt: '2026-01-01T00:00:00.000Z',
    options: { repeat: 1 },
    runs: [
      run('todo-api/bug-get-by-id-crash', 'compared', [
        {
          kind: 'new-failure',
          summary: 's',
          probe: { description: 'GET /todos/:id', kind: 'http', method: 'GET', path: '/todos/:id', sentPath: '/todos/t-41' },
        },
      ]),
      run('todo-api/bug-stats-missing-field', 'could-not-verify'),
      run('todo-api/clean-baseline', 'compared'),
      run('todo-api/clean-stats-timestamp', 'compared', [
        { kind: 'new-failure', summary: 's', probe: { description: 'GET /stats', kind: 'http', method: 'GET', path: '/stats', sentPath: '/stats' } },
      ]),
    ],
  };
  const file = join(makeTempDir('riron-evalres-'), 'results.json');
  writeFileSync(file, JSON.stringify(results));
  return file;
}

describe('eval CLI', () => {
  it('eval:score prints the expected numbers from a saved results file', async () => {
    const { code, stdout } = await runCli(['score', writeResults()], makeTempDir('riron-home-'));
    expect(code).toBe(0);
    expect(stdout).toContain('4 case runs');
    expect(stdout).toContain('suspected precision: 1/2 = 50.0 %');
    expect(stdout).toContain('suspected false positives per 100 inspections: 1 / 3 = 33.3 (completed clean runs: 2)');
    expect(stdout).toContain('clean cases only: 1 / 2 = 50.0 (completed clean runs: 2)');
    expect(stdout).toContain('planted-bug recall (checks off): 1/2 = 50.0 %');
    expect(stdout).toContain('planted-bug recall, probe-only: 1/2 = 50.0 %');
    expect(stdout).toContain('could-not-verify rate over all runs: 1/4 = 25.0 %');
    expect(stdout).toContain('confirmed precision: n/a: no confirmed findings until the gate (Task 10)');
  });

  it('eval:score --json prints the score as JSON', async () => {
    const { code, stdout } = await runCli(['score', writeResults(), '--json'], makeTempDir('riron-home-'));
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as { precision: { numerator: number; denominator: number }; recall: { percent: number }; recallProbeOnly: { numerator: number; denominator: number; percent: number } };
    expect(parsed.precision).toMatchObject({ numerator: 1, denominator: 2 });
    expect(parsed.recall.percent).toBe(50);
    expect(parsed.recallProbeOnly).toMatchObject({ numerator: 1, denominator: 2, percent: 50 }); // both figures are in the JSON
  });

  it.each([
    [['score']],
    [['score', '/no/such/results.json']],
    [['--bogus']],
    [['unexpected']],
    [['--repeat', '0']],
    [['--repeat', 'x']],
    [['--app', 'no-such-app']],
    [['--case', 'todo-api/no-such-case']],
    [['score', 'a.json', 'b.json']],
  ])('bad arguments %j exit 2 with usage', async (args) => {
    const { code, stderr } = await runCli(args, makeTempDir('riron-home-'));
    expect(code).toBe(2);
    expect(stderr).toContain('Usage');
  });

  it('eval:pin adds and removes a result folder, and refuses a missing one', async () => {
    const home = makeTempDir('riron-home-');
    const name = '20260101T000000Z-0000000a';
    mkdirSync(join(home, 'evals', name), { recursive: true });

    const add = await runCli(['pin', name], home);
    expect(add.code).toBe(0);
    expect(add.stdout).toContain(`pinned ${name}`);
    expect(readFileSync(join(home, 'evals', 'pinned.txt'), 'utf8')).toBe(`${name}\n`);

    const missing = await runCli(['pin', '20260101T000000Z-0000000b'], home);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('no result folder');

    const remove = await runCli(['pin', name, '--remove'], home);
    expect(remove.code).toBe(0);
    expect(remove.stdout).toContain(`unpinned ${name}`);
    expect(readFileSync(join(home, 'evals', 'pinned.txt'), 'utf8')).toBe('');

    expect((await runCli(['pin'], home)).code).toBe(2);
    expect((await runCli(['--remove'], home)).code).toBe(2);
  });
});
