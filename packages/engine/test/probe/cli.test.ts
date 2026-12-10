import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { makeTempDir, writeRepoFile } from '../helpers/git.js';
import { CLI_JS, SERVER_JS, fixtureRecipe, makeFixture } from '../helpers/probe-fixture.js';
import { makeRestartRepo } from '../helpers/restart-fixture.js';
import { writeFiles } from '../helpers/run.js';

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function runCli(args: string[], home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/diff.ts', ...args], {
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

function recipeFile(): string {
  const dir = makeTempDir('riron-recipe-');
  writeFiles(dir, { 'recipe.json': JSON.stringify(fixtureRecipe) });
  return join(dir, 'recipe.json');
}

describe('diff CLI', () => {
  it('prints the sections in order and exits 1 when there is a suspected finding', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'server.js', SERVER_JS.replace("items: ['a', 'b', 'c']", "items: ['a']").replace('send(res, 200, { ok: true })', 'send(res, 500, { ok: false })'));
    const { code, stdout } = await runCli([repo, '--recipe', recipeFile()], makeTempDir('riron-home-'));
    expect(code).toBe(1);
    const order = [
      'Note: runs are not sandboxed; only run projects you trust.',
      'discovered: 5 routes, 0 pages, 1 bins',
      'probes: 8',
      'run reference-a: ready; start',
      'run new: ready; start',
      'coverage: ',
      'suspected findings: 1',
      '[suspected, differential probe] GET /health: status 500',
      'changes (not findings until AI judging and the gate): 1',
      'json:$.items',
      'total: ',
      'report: ',
    ];
    let at = -1;
    for (const part of order) {
      const found = stdout.indexOf(part, at + 1);
      expect(found, `"${part}" in order in:\n${stdout}`).toBeGreaterThan(at);
      at = found;
    }
  });

  it('--json prints only the report and a changed-only result exits 0', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'cli.js', CLI_JS.replace("'1.0.0'", "'9.9.9'"));
    const home = makeTempDir('riron-home-');
    const { code, stdout } = await runCli([repo, '--recipe', recipeFile(), '--json'], home);
    expect(code).toBe(0);
    const report = JSON.parse(stdout) as { status: string; findings: unknown[]; coverage: { byVerdict: Record<string, number> } };
    expect(report.status).toBe('compared');
    expect(report.findings).toEqual([]);
    expect(report.coverage.byVerdict).toEqual({ same: 7, changed: 1 });
  });

  it('--probes reads a probes file; --reference picks the revision', async () => {
    const repo = makeFixture();
    const probesFile = join(makeTempDir('riron-probes-'), 'probes.json');
    writeFiles(dirname(probesFile), {
      'probes.json': JSON.stringify([{ id: 'only', kind: 'http', source: 'file', request: { method: 'GET', path: '/health' } }]),
    });
    const { code, stdout } = await runCli([repo, '--recipe', recipeFile(), '--probes', probesFile, '--reference', 'HEAD', '--json'], makeTempDir('riron-home-'));
    expect(code).toBe(0);
    const report = JSON.parse(stdout) as { coverage: { probes: number }; reference: { rev: string } };
    expect(report.coverage.probes).toBe(1);
    expect(report.reference.rev).toBe('HEAD');
    expect(readFileSync(probesFile, 'utf8')).toContain('only');
  });

  it('shows each restart and lists the probes that were not run', async () => {
    const repo = makeRestartRepo({}, { crash: ['/crash1', '/crash2', '/crash3'] });
    const probesFile = join(makeTempDir('riron-probes-'), 'probes.json');
    const probe = (path: string) => ({ id: path, kind: 'http', source: 'file', request: { method: 'GET', path } });
    writeFiles(dirname(probesFile), { 'probes.json': JSON.stringify(['/ok0', '/crash1', '/ok1', '/crash2', '/ok2', '/crash3', '/ok3'].map(probe)) });
    const { code, stdout } = await runCli([repo, '--recipe', recipeFile(), '--probes', probesFile], makeTempDir('riron-home-'));
    expect(code).toBe(1);
    expect(stdout).toContain("restart: the new version's app ended during `GET /crash1`; restarted (1 of 2); 2 more probes ran");
    expect(stdout).toContain("restart: the new version's app ended during `GET /crash2`; restarted (2 of 2); 2 more probes ran");
    expect(stdout).toContain("restart: the new version's app ended during `GET /crash3`; not restarted (the limit of 2 restarts is reached); 1 probe not run");
    expect(stdout).toContain('not run (not findings): 1\n  - GET /ok3: app ended');
    expect(stdout).toContain('suspected findings: 3');
    expect(stdout).toContain('run new-restart-1: ready; start');
    expect(stdout).toContain('run reference-restart-2: ready; start');
    expect(stdout).toMatch(/coverage: same 3, new-failure 3, not-run 1;/);
  });

  it('exits 2 on bad usage', async () => {
    const home = makeTempDir('riron-home-');
    expect((await runCli([], home)).code).toBe(2);
    expect((await runCli(['somewhere', '--concurrency', '9'], home)).code).toBe(2);
    expect((await runCli(['somewhere', '--nope'], home)).code).toBe(2);
    const invalid = join(makeTempDir('riron-probes-'), 'bad.json');
    writeFiles(dirname(invalid), { 'bad.json': '[{"id":"x","kind":"http","source":"file","request":{"method":"GET","path":"http://evil/x"}}]' });
    const result = await runCli([makeFixture(), '--recipe', recipeFile(), '--probes', invalid], home);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('must start with "/"');
  });
});
