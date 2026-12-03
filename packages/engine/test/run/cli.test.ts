import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { FAKE_MODULE_FILES, pidAlive, waitFor, waitUntilDead, writeFiles } from '../helpers/run.js';

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface CliRun {
  output: () => string;
  exit: Promise<number | null>;
  signal: (name: NodeJS.Signals) => void;
}

function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): CliRun {
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/run.ts', ...args], {
    cwd: engineDir,
    env: { PATH: process.env.PATH, RIRON_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exit = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  return { output: () => output, exit, signal: (name) => child.kill(name) };
}

function makeProject(pidsDir: string) {
  const repo = createRepo();
  writeRepoFile(repo, '.gitignore', 'node_modules/\n');
  writeRepoFile(repo, 'package.json', '{"name":"app","scripts":{"dev":"node server.js"}}');
  writeRepoFile(
    repo,
    'server.js',
    `require('fs').writeFileSync(require('path').join(process.env.PIDS_DIR, 'server'), String(process.pid));
     require('fs').writeFileSync(require('path').join(process.env.PIDS_DIR, 'env.json'), JSON.stringify(process.env));
     require('http').createServer((q, r) => r.end('cli fixture')).listen(Number(process.env.PORT), '127.0.0.1');`,
  );
  commitAll(repo, 'init');
  writeFiles(repo, FAKE_MODULE_FILES);
  const recipeFile = join(makeTempDir('riron-recipe-'), 'recipe.json');
  writeFiles(dirname(recipeFile), {
    'recipe.json': JSON.stringify({ command: [process.execPath, 'server.js'], env: { PIDS_DIR: pidsDir }, ready: { kind: 'http' } }),
  });
  return { repo, recipeFile };
}

describe('run CLI', () => {
  it('--once: prints the sandbox note, starts the app, stops it and exits 0', async () => {
    const home = makeTempDir('riron-home-');
    const pidsDir = makeTempDir('riron-pids-');
    const { repo, recipeFile } = makeProject(pidsDir);

    const cli = runCli([repo, '--recipe', recipeFile, '--once'], home);
    expect(await cli.exit).toBe(0);
    const out = cli.output();
    expect(out).toContain('Note: runs are not sandboxed; only run projects you trust.');
    expect(out).toMatch(/exported snapshot [0-9a-f]{40} to /);
    expect(out).toMatch(/run id: \d{8}T\d{6}Z-[0-9a-f]{8}/);
    expect(out).toMatch(/ready at http:\/\/127\.0\.0\.1:\d+ in \d+ ms/);
    expect(out).toContain('tree kill left nothing behind');
    const pid = Number(readFileSync(join(pidsDir, 'server'), 'utf8'));
    expect(pidAlive(pid)).toBe(false);
    expect(readdirSync(join(home, 'runs'))).toEqual([]);
  }, 60_000);

  it('--once: does not pass secrets from the CLI environment to the app', async () => {
    const home = makeTempDir('riron-home-');
    const pidsDir = makeTempDir('riron-pids-');
    const { repo, recipeFile } = makeProject(pidsDir);

    const cli = runCli([repo, '--recipe', recipeFile, '--once'], home, { RIRON_TEST_SECRET: 'leak' });
    expect(await cli.exit).toBe(0);
    const envText = readFileSync(join(pidsDir, 'env.json'), 'utf8');
    const env = JSON.parse(envText) as Record<string, string>;
    expect(Object.keys(env)).toContain('PORT'); // the file is the app's real environment
    expect(Object.keys(env)).not.toContain('RIRON_TEST_SECRET');
    expect(Object.values(env).some((value) => value.includes('leak'))).toBe(false);
    expect(envText).not.toContain('leak');
  }, 60_000);

  it('--once: prints "could not verify" with the reason and exits 1 for an app that ignores $PORT', async () => {
    const home = makeTempDir('riron-home-');
    const { repo } = makeProject(makeTempDir('riron-pids-'));
    const recipeFile = join(makeTempDir('riron-recipe-'), 'recipe.json');
    writeFiles(dirname(recipeFile), {
      'recipe.json': JSON.stringify({
        command: [process.execPath, '-e', "require('net').createServer().listen(0, '127.0.0.1'); setInterval(() => {}, 1000)"],
        ready: { kind: 'http' },
        startTimeoutMs: 20_000,
      }),
    });
    const cli = runCli([repo, '--recipe', recipeFile, '--once'], home);
    expect(await cli.exit).toBe(1);
    expect(cli.output()).toMatch(/could not verify: the app listens on port \d+, not the assigned port \d+ \(it ignores \$PORT\)/);
    expect(readdirSync(join(home, 'runs'))).toEqual([]);
  }, 60_000);

  it('--once: exits 1 and shows the log tail when the app fails', async () => {
    const home = makeTempDir('riron-home-');
    const { repo } = makeProject(makeTempDir('riron-pids-'));
    const recipeFile = join(makeTempDir('riron-recipe-'), 'recipe.json');
    writeFiles(dirname(recipeFile), {
      'recipe.json': JSON.stringify({ command: [process.execPath, '-e', "console.log('dying words'); process.exit(4)"], ready: { kind: 'http' } }),
    });
    const cli = runCli([repo, '--recipe', recipeFile, '--once'], home);
    expect(await cli.exit).toBe(1);
    expect(cli.output()).toContain('failed: exited (exit code 4');
    expect(cli.output()).toContain('dying words');
  }, 60_000);

  it('without --once: stays up until SIGINT, then kills the tree and deletes the run folder', async () => {
    const home = makeTempDir('riron-home-');
    const pidsDir = makeTempDir('riron-pids-');
    const { repo, recipeFile } = makeProject(pidsDir);

    const cli = runCli([repo, '--recipe', recipeFile], home);
    await waitFor(() => cli.output().includes('Press Ctrl-C'), 30_000, 'the CLI to be ready');
    const pid = Number(readFileSync(join(pidsDir, 'server'), 'utf8'));
    expect(pidAlive(pid)).toBe(true);
    expect(readdirSync(join(home, 'runs'))).toHaveLength(1);

    cli.signal('SIGINT');
    expect(await cli.exit).toBe(0);
    await waitUntilDead(pid, 5000);
    expect(readdirSync(join(home, 'runs'))).toEqual([]);
    expect(cli.output()).toContain('stopped; run folder removed');
  }, 60_000);

  it('keeps its export lease alive with a heartbeat while the app runs, and removes it on exit', async () => {
    const home = makeTempDir('riron-home-');
    const pidsDir = makeTempDir('riron-pids-');
    const { repo, recipeFile } = makeProject(pidsDir);

    const cli = runCli([repo, '--recipe', recipeFile], home, { RIRON_LEASE_HEARTBEAT_MS: '1000' });
    await waitFor(() => cli.output().includes('Press Ctrl-C'), 30_000, 'the CLI to be ready');
    const leaseFile = (): string | undefined => {
      const project = join(home, 'snapshots', readdirSync(join(home, 'snapshots'))[0] as string);
      const dir = join(project, 'exports.leases');
      const name = existsSync(dir) ? readdirSync(dir)[0] : undefined;
      return name === undefined ? undefined : join(dir, name);
    };
    const lease = leaseFile() as string;
    expect(lease).toBeDefined();
    const first = statSync(lease).mtimeMs;
    await waitFor(() => statSync(lease).mtimeMs > first, 10_000, 'the lease to be refreshed');

    cli.signal('SIGINT');
    expect(await cli.exit).toBe(0); // exits normally: the timer does not keep it alive
    expect(existsSync(lease)).toBe(false);
  }, 60_000);

  it('uses a recipe suggested from package.json when --recipe is missing', async () => {
    const home = makeTempDir('riron-home-');
    const repo = createRepo();
    writeRepoFile(repo, 'package.json', '{"name":"app"}');
    commitAll(repo, 'init');
    const cli = runCli([repo, '--once'], home);
    expect(await cli.exit).toBe(1);
    expect(cli.output()).toContain('no "dev", "start", "serve" script');
    expect(existsSync(join(home, 'runs'))).toBe(false);
  }, 60_000);
});
