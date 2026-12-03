import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { activeLeaseHeartbeats, diffProject, projectFolderName } from '../../src/index.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { backdate, listDirFull } from '../helpers/gitdir.js';
import { fixtureRecipe, makeFixture, SERVER_JS } from '../helpers/probe-fixture.js';
import { listFiles } from '../helpers/tree.js';

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GB = 1024 ** 3;

interface CliResult {
  code: number | null;
  output: string;
}

/** The real `snapshot` CLI as a child process, with its own RIRON_HOME. */
function runSnapshotCli(repo: string, exportDir: string, home: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/snapshot.ts', repo, '--export', exportDir], {
      cwd: engineDir,
      env: { PATH: process.env.PATH, RIRON_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('8. two engine processes capturing the same project at the same moment', () => {
  it('both succeed, both exports are correct, the store has no partial files and no lease is left', async () => {
    const repo = createRepo();
    for (let i = 0; i < 40; i++) writeRepoFile(repo, `src/pkg${i % 5}/file${i}.ts`, `export const n${i} = ${i};\n`);
    commitAll(repo, 'init');
    writeRepoFile(repo, 'untracked.txt', 'untracked');
    const home = makeTempDir('riron-home-');
    const outA = join(makeTempDir('riron-export-'), 'out');
    const outB = join(makeTempDir('riron-export-'), 'out');

    const [a, b] = await Promise.all([runSnapshotCli(repo, outA, home), runSnapshotCli(repo, outB, home)]);

    expect({ code: a.code, output: a.output }).toMatchObject({ code: 0 });
    expect({ code: b.code, output: b.output }).toMatchObject({ code: 0 });
    const expected = listFiles(repo).filter((f) => !f.startsWith('.git/'));
    expect(listFiles(outA)).toEqual(expected);
    expect(listFiles(outB)).toEqual(expected);
    for (const file of expected) {
      expect(readFileSync(join(outA, file), 'utf8')).toBe(readFileSync(join(repo, file), 'utf8'));
      expect(readFileSync(join(outB, file), 'utf8')).toBe(readFileSync(join(repo, file), 'utf8'));
    }
    const project = join(home, 'snapshots', projectFolderName(repo));
    expect(listFiles(join(project, 'objects')).every((f) => /^[0-9a-f]{2}\/[0-9a-f]{38}$/.test(f))).toBe(true);
    expect(readdirSync(join(project, 'objects.leases'))).toEqual([]);
    expect(existsSync(join(project, 'objects.purge'))).toBe(false);
  });
});

describe('the full diffProject flow', () => {
  it('4. leaves every file and folder under the repository git dir identical, timestamps included', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'server.js', SERVER_JS.replace("items: ['a', 'b', 'c']", "items: ['a', 'b']"));
    writeRepoFile(repo, 'untracked.txt', 'untracked');
    const home = makeTempDir('riron-home-');
    const gitDir = join(repo, '.git');
    backdate(gitDir);
    const before = listDirFull(gitDir);

    // Reference HEAD (the default). Twice, so the second run meets a populated store.
    const first = await diffProject({ home, projectRoot: repo, recipe: fixtureRecipe, probes: [] });
    const second = await diffProject({ home, projectRoot: repo, recipe: fixtureRecipe, probes: [] });

    expect(first.report.reference.rev).toBe('HEAD');
    expect(second.report.next.treeId).toBe(first.report.next.treeId);
    expect(listDirFull(gitDir)).toEqual(before);
    const project = join(home, 'snapshots', projectFolderName(repo));
    expect(readdirSync(join(project, 'objects.leases'))).toEqual([]);
    expect(existsSync(join(project, 'objects'))).toBe(true);
  });

  it('9c. a low-disk purge comes back as a diff warning, and the store is cleared', async () => {
    const repo = makeFixture();
    const home = makeTempDir('riron-home-');
    const result = await diffProject({
      home,
      projectRoot: repo,
      recipe: fixtureRecipe,
      probes: [],
      storeGuard: { freeSpaceBytes: async () => 2 * GB },
    });
    expect(result.report.warnings).toContain(
      "low disk space (2 GB free): Riron's object store for this project was cleared; the next snapshot rebuilds it",
    );
    expect(existsSync(join(home, 'snapshots', projectFolderName(repo), 'objects'))).toBe(false);
  });

  it('12. export retention removing exports leaves the git dir identical (timestamps included), keeps the protected exports and leaves no lease', async () => {
    const repo = makeFixture();
    const home = makeTempDir('riron-home-');
    const gitDir = join(repo, '.git');
    const project = join(home, 'snapshots', projectFolderName(repo));
    backdate(gitDir);
    const before = listDirFull(gitDir);

    const seen = new Set<string>();
    let last: Awaited<ReturnType<typeof diffProject>> | undefined;
    for (let i = 0; i < 4; i++) {
      writeRepoFile(repo, 'untracked.txt', `change ${i}`); // a different tree each time
      last = await diffProject({
        home,
        projectRoot: repo,
        recipe: fixtureRecipe,
        probes: [],
        exportRetention: { keepExports: 1, freeSpaceBytes: async () => 100 * GB },
      });
      seen.add(last.report.next.treeId);
      expect(existsSync(join(project, last.report.next.treeId))).toBe(true); // in use until the end
      expect(existsSync(join(project, last.report.reference.treeId))).toBe(true);
    }

    expect(seen.size).toBe(4);
    // Cap of 1, but the newest snapshot and the current reference are protected: exactly those two remain.
    const exports = readdirSync(project).filter((name) => /^[0-9a-f]{40}$/.test(name)).sort();
    expect(exports).toEqual([last?.report.next.treeId, last?.report.reference.treeId].sort());
    expect(JSON.parse(readFileSync(join(project, 'exports.state.json'), 'utf8'))).toEqual({
      latestSnapshot: last?.report.next.treeId,
      latestReference: last?.report.reference.treeId,
    });
    expect(readdirSync(join(project, 'exports.leases'))).toEqual([]);
    expect(readdirSync(project).filter((name) => name.startsWith('exports.trash-') || name === 'exports.purge')).toEqual([]);
    expect(listDirFull(gitDir)).toEqual(before);
  });

  it('a low-disk export retention comes back as a diff warning that never claims a removal that did not happen', async () => {
    const repo = makeFixture();
    const home = makeTempDir('riron-home-');
    writeRepoFile(repo, 'untracked.txt', 'x');
    const result = await diffProject({
      home,
      projectRoot: repo,
      recipe: fixtureRecipe,
      probes: [],
      exportRetention: { freeSpaceBytes: async () => 4 * GB },
    });
    // Only the newest snapshot and the current reference exist, and both are protected.
    expect(result.report.warnings).toContain(
      'low disk space (4 GB free): no exports could be removed for this project (all are in use or the newest snapshot and reference)',
    );
    expect(result.report.warnings.some((w) => w.includes('kept only the exports in use'))).toBe(false);
  });

  it('Revision 1: diffProject heartbeats both export leases while it runs and stops the heartbeat when it returns', async () => {
    const repo = makeFixture();
    const home = makeTempDir('riron-home-');
    writeRepoFile(repo, 'untracked.txt', 'x');
    const beats = new Set<string>();
    const before = activeLeaseHeartbeats();

    const result = await diffProject({
      home,
      projectRoot: repo,
      recipe: fixtureRecipe,
      probes: [],
      leaseHeartbeat: { intervalMs: 15, onBeat: (path) => beats.add(path) },
    });

    expect(result.report.next.treeId).not.toBe(result.report.reference.treeId);
    expect([...beats].map((path) => path.split('/').pop()?.split('.')[0]).sort()).toEqual([result.report.next.treeId, result.report.reference.treeId].sort());
    expect(activeLeaseHeartbeats()).toBe(before); // stopped: no timer left running
    expect(readdirSync(join(home, 'snapshots', projectFolderName(repo), 'exports.leases'))).toEqual([]);
  });

  it('Revision 1: a failing diffProject also stops the heartbeat', async () => {
    const repo = makeFixture();
    const home = makeTempDir('riron-home-');
    const before = activeLeaseHeartbeats();
    await expect(
      diffProject({ home, projectRoot: repo, rev: 'no-such-revision', recipe: fixtureRecipe, probes: [], leaseHeartbeat: { intervalMs: 15 } }),
    ).rejects.toThrow();
    expect(activeLeaseHeartbeats()).toBe(before);
    expect(readdirSync(join(home, 'snapshots', projectFolderName(repo), 'exports.leases'))).toEqual([]);
  });
});
