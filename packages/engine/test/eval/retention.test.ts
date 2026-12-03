import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PinError, applyEvalRetention, describeEvalRetention, lockfileHash, parsePinned, setPinned } from '../../src/eval/index.js';
import type { LoadedCorpus } from '../../src/eval/index.js';
import { makeTempDir } from '../helpers/git.js';

/** Result folder names `20260101T0000NNZ-<hex>`; a larger n is newer. */
const resultName = (n: number): string => `202601${String(Math.floor(n / 60) + 1).padStart(2, '0')}T00${String(n % 60).padStart(2, '0')}00Z-${n.toString(16).padStart(8, '0')}`;

function makeHome(count: number): string {
  const home = makeTempDir('riron-home-');
  for (let n = 0; n < count; n++) {
    mkdirSync(join(home, 'evals', resultName(n)), { recursive: true });
    writeFileSync(join(home, 'evals', resultName(n), 'results.json'), '{}');
  }
  return home;
}

const results = (home: string): string[] => readdirSync(join(home, 'evals')).filter((name) => /^\d{8}T\d{6}Z-[0-9a-f]+$/.test(name)).sort();

/** A corpus with two apps whose lockfiles are `lock-<name>`. */
function makeCorpus(): { corpus: LoadedCorpus; hashes: Record<string, string> } {
  const rootDir = makeTempDir('riron-corpus-');
  const hashes: Record<string, string> = {};
  const apps = ['alpha', 'beta-app'].map((name) => {
    mkdirSync(join(rootDir, 'apps', name), { recursive: true });
    const lock = `{"lock":"${name}"}`;
    writeFileSync(join(rootDir, 'apps', name, 'package-lock.json'), lock);
    hashes[name] = lockfileHash(lock);
    return { name, dir: `apps/${name}`, recipe: { command: ['node', 'x.js'], ready: { kind: 'http' as const } } };
  });
  return { corpus: { version: 'v0', apps, rootDir, cases: [] } as unknown as LoadedCorpus, hashes };
}

describe('eval retention', () => {
  it('9. 25 result folders are cut to the newest 20; a pinned old one survives; deps/ is untouched', async () => {
    const home = makeHome(25);
    mkdirSync(join(home, 'evals', 'deps', 'whatever-123'), { recursive: true });
    writeFileSync(join(home, 'evals', 'pinned.txt'), `# baseline\n${resultName(1)}  # the one to keep\n\n`);
    const { corpus } = makeCorpus();

    const result = await applyEvalRetention({ home, corpus });

    // Not counted against the 20: the pinned folder stays on top of the newest 20.
    expect(results(home)).toEqual([resultName(1), ...Array.from({ length: 20 }, (_, i) => resultName(i + 5))]);
    expect(result.removedResults).toEqual([0, 2, 3, 4].map(resultName).sort());
    expect(existsSync(join(home, 'evals', 'deps', 'whatever-123'))).toBe(true); // not a corpus app's cache name
    expect(existsSync(join(home, 'evals', 'pinned.txt'))).toBe(true);
    expect(describeEvalRetention(result)).toBe('retention: removed 4 old result folders and 0 old dependency caches');
  });

  it('keeps everything when there are 20 or fewer folders, and works without an evals folder', async () => {
    const home = makeHome(20);
    const { corpus } = makeCorpus();
    const result = await applyEvalRetention({ home, corpus });
    expect(result).toEqual({ removedResults: [], removedDeps: [] });
    expect(describeEvalRetention(result)).toBe('retention: nothing to remove');
    expect(await applyEvalRetention({ home: makeTempDir('riron-home-'), corpus })).toEqual({ removedResults: [], removedDeps: [] });
  });

  it('10. stale dependency caches are removed; the current lockfile folders and .tmp-* folders survive', async () => {
    const home = makeHome(1);
    const { corpus, hashes } = makeCorpus();
    const deps = join(home, 'evals', 'deps');
    const current = [`alpha-${hashes.alpha}`, `beta-app-${hashes['beta-app']}`];
    const tmp = [`alpha-${'0'.repeat(12)}.tmp-ab12cd34`, `${current[0]}.tmp-ab12cd34`];
    const stale = [`alpha-${'1'.repeat(12)}`, `beta-app-${'2'.repeat(12)}`, `gone-app-${'3'.repeat(12)}`];
    for (const name of [...current, ...tmp, ...stale]) {
      mkdirSync(join(deps, name, 'node_modules'), { recursive: true });
      writeFileSync(join(deps, name, 'node_modules', 'x'), 'x');
    }

    const result = await applyEvalRetention({ home, corpus });

    expect(result.removedDeps).toEqual([...stale].sort());
    expect(readdirSync(deps).sort()).toEqual([...current, ...tmp].sort());
    expect(existsSync(join(deps, current[0] as string, 'node_modules', 'x'))).toBe(true);
  });

  it('10b. an unreadable lockfile means the dependency cache is left alone', async () => {
    const home = makeHome(1);
    const { corpus } = makeCorpus();
    const stale = join(home, 'evals', 'deps', `alpha-${'1'.repeat(12)}`);
    mkdirSync(stale, { recursive: true });
    const result = await applyEvalRetention({ home, corpus: { ...corpus, rootDir: join(corpus.rootDir, 'missing') } });
    expect(result.removedDeps).toEqual([]);
    expect(existsSync(stale)).toBe(true);
  });
});

describe('eval:pin', () => {
  const name = resultName(3);

  it('11. adds and removes a name, keeps comments and other lines, refuses a missing folder', async () => {
    const home = makeHome(5);
    const file = join(home, 'evals', 'pinned.txt');

    expect(await setPinned(home, name)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(`${name}\n`);
    expect(await setPinned(home, name)).toBe(false); // already pinned: nothing changes
    expect(readFileSync(file, 'utf8')).toBe(`${name}\n`);

    writeFileSync(file, `# Pinned eval result folders\n# baseline\n${name}\n`);
    expect(await setPinned(home, resultName(4))).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(`# Pinned eval result folders\n# baseline\n${name}\n${resultName(4)}\n`);
    expect(parsePinned(readFileSync(file, 'utf8'))).toEqual([name, resultName(4)]);

    expect(await setPinned(home, name, { remove: true })).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(`# Pinned eval result folders\n# baseline\n${resultName(4)}\n`);
    expect(await setPinned(home, name, { remove: true })).toBe(false); // was not pinned

    const before = readFileSync(file, 'utf8');
    await expect(setPinned(home, resultName(30))).rejects.toThrow(PinError); // well-formed name, no such folder
    await expect(setPinned(home, '../../etc')).rejects.toThrow(PinError); // not a result folder name
    await expect(setPinned(home, 'deps')).rejects.toThrow(PinError);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(join(home, 'evals')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('removing the last pin leaves an empty file, and a removal needs no folder', async () => {
    const home = makeHome(1);
    const gone = resultName(40);
    writeFileSync(join(home, 'evals', 'pinned.txt'), `${gone}\n`);
    expect(await setPinned(home, gone, { remove: true })).toBe(true);
    expect(readFileSync(join(home, 'evals', 'pinned.txt'), 'utf8')).toBe('');
  });

  it('parsePinned ignores comments, blank lines and trailing comments', () => {
    expect(parsePinned('# c\n\n  a-1  \nb-2 # note\n')).toEqual(['a-1', 'b-2']);
  });
});
