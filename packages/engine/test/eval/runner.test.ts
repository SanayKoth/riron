import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCorpus } from '../../src/eval/corpus.js';
import { SelectionError, checksRecord, engineInfo, runCorpus, selectCases, sentPathOf } from '../../src/eval/runner.js';
import type { RunResults } from '../../src/eval/types.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'eval');

/** Path -> sha256 of every file under `dir`. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[full.slice(dir.length)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

function realHomeState(): string {
  const dir = join(homedir(), '.riron');
  if (!existsSync(dir)) return 'absent';
  const list = (current: string): string[] =>
    readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
      const full = join(current, entry.name);
      return entry.isDirectory() ? [full, ...list(full)] : [`${full}:${statSync(full).mtimeMs}`];
    });
  return list(dir).sort().join('\n');
}

describe('runCorpus on the fixture corpus', () => {
  it('catches the bug, passes the clean cases, writes results and leaves nothing behind', async () => {
    const corpus = loadCorpus(fixtureDir);
    const before = fingerprint(fixtureDir);
    const realHomeBefore = realHomeState();
    const home = makeTempDir('riron-evalhome-');
    const tmpRoot = makeTempDir('riron-evaltmp-');
    const events: string[] = [];

    const { outputDir, results, score } = await runCorpus({
      corpus,
      home,
      tmpRoot,
      onProgress: (event) => events.push(event.kind),
    });

    const outcomes = Object.fromEntries(score.runScores.map((run) => [run.caseId, run.outcome]));
    expect(outcomes).toEqual({
      'mini/bug-throws': 'caught',
      'mini/clean-baseline': 'ok',
      'mini/clean-timestamp': 'ok',
    });
    expect(score.recall).toMatchObject({ numerator: 1, denominator: 1 });
    expect(score.falsePositivesPer100.invalid).toBe(0);
    expect(events).toContain('deps');

    // results.json and score.json are written under <home>/evals/<name>/
    expect(dirname(outputDir)).toBe(join(home, 'evals'));
    expect(outputDir).toMatch(/\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    const saved = JSON.parse(readFileSync(join(outputDir, 'results.json'), 'utf8')) as RunResults;
    expect(saved.corpusVersion).toBe('fixture');
    expect(saved.node).toBe(process.version);
    expect(saved.engineCommit).toMatch(/^[0-9a-f]{40}|unknown/);
    expect(typeof saved.startedAt).toBe('string');
    expect(saved.runs).toHaveLength(3);
    expect(JSON.parse(readFileSync(join(outputDir, 'score.json'), 'utf8')).recall.numerator).toBe(1);
    expect(existsSync(join(home, 'evals', 'deps'))).toBe(true);

    // every finding and probe verdict is recorded, and sentPath is recorded per probe
    const bugRun = saved.runs.find((run) => run.caseId === 'mini/bug-throws');
    expect(bugRun?.findings).toHaveLength(1);
    expect(bugRun?.findings[0]?.probe).toMatchObject({ kind: 'http', method: 'GET', path: '/items/:id', sentPath: '/items/i-7', description: 'GET /items/:id' });
    const paramVerdict = bugRun?.verdicts.find((verdict) => verdict.probe.kind === 'http' && verdict.probe.path === '/items/:id');
    expect(paramVerdict).toMatchObject({ verdict: 'new-failure', probe: { sentPath: '/items/i-7' } });
    for (const verdict of bugRun?.verdicts ?? []) {
      if (verdict.probe.kind === 'http' && !verdict.probe.path.includes(':')) expect(verdict.probe.sentPath).toBe(verdict.probe.path);
    }

    // nothing written into the fixture (the base app is byte-identical), nothing left in temp
    expect(fingerprint(fixtureDir)).toEqual(before);
    expect(readdirSync(tmpRoot)).toEqual([]);
    expect(readdirSync(home).sort()).toEqual(['evals']); // temp homes were separate and are gone
    expect(realHomeState()).toBe(realHomeBefore);
  }, 120_000);

  it('records an exception in one case as an error and carries on; repeats are recorded', async () => {
    const corpus = loadCorpus(fixtureDir);
    const broken = { ...corpus, cases: corpus.cases.map((testCase) => (testCase.id === 'mini/bug-throws' ? { ...testCase, patchPath: join(fixtureDir, 'missing.patch') } : testCase)) };
    const tmpRoot = makeTempDir('riron-evaltmp-');
    const { results, score } = await runCorpus({ corpus: broken, home: makeTempDir('riron-evalhome-'), tmpRoot, repeat: 2, caseId: undefined });
    expect(results.runs).toHaveLength(6);
    const errors = results.runs.filter((run) => run.status === 'error');
    expect(errors).toHaveLength(2);
    expect(errors[0]?.errors[0]).toBeTruthy();
    expect(score.outcomes.error).toBe(2);
    expect(score.outcomes.ok).toBe(4);
    expect(score.repeats).toBe(2);
    expect(readdirSync(tmpRoot)).toEqual([]);
  }, 120_000);
});

describe('fast checks in runCorpus', () => {
  it('records the checks of every case by default (all absent in the fixture app) and nothing with checks off', async () => {
    const corpus = loadCorpus(fixtureDir);
    const tmpRoot = makeTempDir('riron-evaltmp-');
    const on = await runCorpus({ corpus, home: makeTempDir('riron-evalhome-'), tmpRoot, caseId: 'mini/bug-throws' });
    expect(on.results.options.checks).toBe(true);
    expect(on.results.runs[0]?.checks).toMatchObject({ status: 'ran', cache: { hits: 0, needed: 0 }, signals: [] });
    expect(on.results.runs[0]?.checks?.perCheck.map((check) => check.verdict)).toEqual(['absent', 'absent', 'absent', 'absent']);
    expect(on.score.checks?.runs).toBe(1);
    const off = await runCorpus({ corpus, home: makeTempDir('riron-evalhome-'), tmpRoot, caseId: 'mini/bug-throws', checks: false });
    expect(off.results.options.checks).toBe(false);
    expect(off.results.runs[0]?.checks).toBeUndefined();
    expect(off.score.checks).toBeUndefined();
    expect(off.results.runs[0]?.findings).toHaveLength(1); // the probe stage is as in v0
    expect(readdirSync(tmpRoot)).toEqual([]); // the shared check cache folder is removed too
  }, 120_000);
});

describe('selection and helpers', () => {
  const corpus = loadCorpus(fixtureDir);
  it('selects by app and case id and rejects unknown names', () => {
    expect(selectCases(corpus, { app: 'mini' })).toHaveLength(3);
    expect(selectCases(corpus, { caseId: 'mini/bug-throws' })).toHaveLength(1);
    expect(() => selectCases(corpus, { app: 'nope' })).toThrow(SelectionError);
    expect(() => selectCases(corpus, { caseId: 'mini/nope' })).toThrow(SelectionError);
  });
  it('builds the sent path from bindings', () => {
    const bindings = [
      { probeId: 'p1', param: 'id', value: 't-41', from: 'x' },
      { probeId: 'p2', param: 'id', value: 'other', from: 'x' },
    ];
    expect(sentPathOf('/todos/:id', 'p1', bindings)).toBe('/todos/t-41');
    expect(sentPathOf('/todos/:id/history?x=1', 'p1', bindings)).toBe('/todos/t-41/history?x=1');
    expect(sentPathOf('/todos/:id', 'p3', bindings)).toBe('/todos/:id');
    expect(sentPathOf('/todos', 'p1', bindings)).toBe('/todos');
  });
});

describe('engine dirty check', () => {
  /** A throwaway repo shaped like the engine: packages/engine/{package.json, src/eval, src/probe}. */
  function engineRepo(): { repo: string; evalDir: string } {
    const repo = createRepo();
    writeRepoFile(repo, 'README.md', 'outside the package\n');
    writeRepoFile(repo, 'packages/engine/package.json', '{"name":"engine"}\n');
    writeRepoFile(repo, 'packages/engine/src/eval/runner.ts', 'export {};\n');
    writeRepoFile(repo, 'packages/engine/src/probe/discover.ts', 'export {};\n');
    commitAll(repo, 'init');
    return { repo, evalDir: join(repo, 'packages', 'engine', 'src', 'eval') };
  }

  it('is clean on a clean tree, and ignores changes outside the engine package', async () => {
    const { repo, evalDir } = engineRepo();
    const clean = await engineInfo(evalDir);
    expect(clean.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(clean.dirty).toBe(false);
    writeRepoFile(repo, 'README.md', 'changed\n');
    expect((await engineInfo(evalDir)).dirty).toBe(false);
  });

  it('sees a changed or new file elsewhere in the engine package, not only in src/eval', async () => {
    const { repo, evalDir } = engineRepo();
    writeRepoFile(repo, 'packages/engine/src/probe/discover.ts', 'export const changed = 1;\n');
    expect((await engineInfo(evalDir)).dirty).toBe(true);
    commitAll(repo, 'second');
    expect((await engineInfo(evalDir)).dirty).toBe(false);
    writeRepoFile(repo, 'packages/engine/src/probe/new-file.ts', 'export {};\n');
    expect((await engineInfo(evalDir)).dirty).toBe(true);
  });

  it('marks the results with +uncommitted-changes when a file outside src/eval is dirty', async () => {
    const { repo, evalDir } = engineRepo();
    writeRepoFile(repo, 'packages/engine/src/probe/discover.ts', 'export const changed = 1;\n');
    const { results } = await runCorpus({
      corpus: loadCorpus(fixtureDir),
      home: makeTempDir('riron-evalhome-'),
      tmpRoot: makeTempDir('riron-evaltmp-'),
      caseId: 'mini/clean-baseline',
      engineDir: evalDir,
    });
    expect(results.engineCommit).toMatch(/^[0-9a-f]{40}\+uncommitted-changes$/);
  }, 120_000);
});

describe('the fast-check record of a case run', () => {
  it('is built from the report: latency, cache, per-check times and the signals', () => {
    const record = checksRecord({
      probesSkipped: 'fast-check failure',
      checks: {
        status: 'ran',
        checks: [
          { id: 'build', verdict: 'same-pass', detail: '', newItems: [], sameFailCount: 0, notes: [], signals: [], reference: { durationMs: 900, peakRssMb: 1, endReason: 'exited', exitCode: 0, cached: true }, next: { durationMs: 800, peakRssMb: 1, endReason: 'exited', exitCode: 0, cached: false } },
          { id: 'test', verdict: 'new-failure', detail: '', newItems: [], sameFailCount: 0, notes: [], relatedTests: 4, signals: [{ kind: 'test-script-changed', checkId: 'test', message: 'x' }], reference: { durationMs: 3000, peakRssMb: 1, endReason: 'exited', exitCode: 0, cached: false }, next: { durationMs: 700, peakRssMb: 1, endReason: 'exited', exitCode: 1, cached: false } },
        ],
        changed: { added: 0, modified: 1, deleted: 0, files: ['a'] },
        cache: { hits: 1, needed: 2, ratePercent: 50 },
        timing: { totalMs: 5000, referenceMs: 3000, nextMs: 1500, latencyMs: 6100 },
        warnings: [],
      },
    });
    expect(record).toEqual({
      status: 'ran',
      latencyMs: 6100,
      cache: { hits: 1, needed: 2 },
      perCheck: [
        { id: 'build', verdict: 'same-pass', referenceMs: 0, nextMs: 800, referenceCached: true },
        { id: 'test', verdict: 'new-failure', referenceMs: 3000, nextMs: 700, referenceCached: false, relatedTests: 4 },
      ],
      signals: ['test-script-changed'],
      probesSkipped: 'fast-check failure',
    });
    expect(checksRecord({})).toBeUndefined();
  });

  it('carries the dependency verification of a dependency-change turn', () => {
    const base = { status: 'could-not-verify' as const, checks: [], changed: { added: 0, modified: 2, deleted: 0, files: [] }, cache: { hits: 0, needed: 0, ratePercent: null }, timing: { totalMs: 1, referenceMs: 0, nextMs: 0, latencyMs: 2 }, warnings: [] };
    expect(checksRecord({ checks: { ...base, dependencies: { changed: true, verified: false, manager: 'npm', reason: 'no node_modules/.package-lock.json: the install may not have finished', entries: 3, ms: 1 } } })?.dependencies).toEqual({
      verified: false,
      manager: 'npm',
      reason: 'no node_modules/.package-lock.json: the install may not have finished',
    });
    expect(checksRecord({ checks: { ...base, dependencies: { changed: true, verified: true, manager: 'npm' } } })?.dependencies).toEqual({ verified: true, manager: 'npm' });
    expect(checksRecord({ checks: base })?.dependencies).toBeUndefined();
  });
});
