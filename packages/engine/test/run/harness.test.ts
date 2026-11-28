import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startApp } from '../../src/run/index.js';
import type { Recipe } from '../../src/run/index.js';
import { makeTempDir } from '../helpers/git.js';
import { listFiles } from '../helpers/tree.js';
import {
  SECRET_BASE_ENV,
  listProcesses,
  makeRunSetup,
  pidAlive,
  portIsFree,
  track,
  waitFor,
  waitUntilDead,
} from '../helpers/run.js';

const httpRecipe: Recipe = { command: [process.execPath, 'server.js'], ready: { kind: 'http' } };

async function start(setup: ReturnType<typeof makeRunSetup>, recipe: Recipe = httpRecipe) {
  return track(await startApp({ ...setup, recipe, baseEnv: SECRET_BASE_ENV }));
}

describe('startApp: readiness and environment', () => {
  it('starts an HTTP app on a random port with a stripped environment, and cleans up on stop', async () => {
    const setup = makeRunSetup();
    const handle = await start(setup);
    const { result } = handle;

    expect(result.status).toBe('ready');
    expect(result.url).toBe(`http://127.0.0.1:${result.port}`);
    expect(result.runId).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    expect(result.startMs).toBeGreaterThan(0);
    expect(result.warnings).toEqual([]);
    expect(await (await fetch(result.url as string)).text()).toBe('hello from fixture');

    const env = (await (await fetch(`${result.url}/env`)).json()) as Record<string, string>;
    expect(env.PORT).toBe(String(result.port));
    expect(env.HOME).toBe(join(handle.runDir, 'home'));
    expect(env.TMPDIR).toBe(join(handle.runDir, 'tmp'));
    expect(env.CI).toBe('1');
    expect(env.PATH).toBe(SECRET_BASE_ENV.PATH);
    expect(Object.keys(env)).not.toContain('ANTHROPIC_API_KEY');
    expect(Object.keys(env)).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(Object.keys(env)).not.toContain('GITHUB_TOKEN');
    expect(JSON.stringify(env)).not.toMatch(/sk-test-anthropic-secret|test-aws-secret|ghp_test_github_secret/);

    expect(handle.runDir).toBe(join(setup.home, 'runs', result.runId));
    expect(existsSync(join(handle.runDir, 'run.json'))).toBe(true);
    const record = JSON.parse(readFileSync(join(handle.runDir, 'run.json'), 'utf8')) as Record<string, unknown>;
    expect(record).toMatchObject({ pid: handle.pid, pgid: handle.pid, port: result.port, command: httpRecipe.command });
    expect(typeof record.startedAt).toBe('string');

    const end = await handle.stop();
    expect(end.reason).toEqual({ kind: 'stopped' });
    expect(end.leftoverPids).toEqual([]);
    expect(await handle.ended).toBe(end);
    expect(await handle.stop()).toBe(end); // idempotent
    expect(pidAlive(handle.pid)).toBe(false);
    expect(existsSync(handle.runDir)).toBe(false);
    expect(await portIsFree(result.port)).toBe(true);
  });

  it('uses a different random port for every run', async () => {
    const setup = makeRunSetup();
    const [a, b] = await Promise.all([start(setup), start(setup)]);
    expect(a.result.status).toBe('ready');
    expect(b.result.status).toBe('ready');
    expect(a.result.port).not.toBe(b.result.port);
    expect(a.runDir).not.toBe(b.runDir);
  });

  it('treats any HTTP status as ready and honours ready.path and portEnv', async () => {
    const server = `
      require('http').createServer((req, res) => { res.statusCode = req.url === '/health' ? 204 : 500; res.end(); })
        .listen(Number(process.env.MY_PORT), '127.0.0.1');`;
    const handle = await start(makeRunSetup({ serverJs: server }), {
      ...httpRecipe,
      portEnv: 'MY_PORT',
      ready: { kind: 'http', path: '/health' },
    });
    expect(handle.result.status).toBe('ready');
    expect((await fetch(`${handle.result.url}/other`)).status).toBe(500);
  });

  it('becomes ready when the log pattern appears (and not before)', async () => {
    const server = `
      console.log('booting');
      setTimeout(() => console.log('Server listening on port ' + process.env.PORT), 700);
      setInterval(() => {}, 1000);`;
    const handle = await start(makeRunSetup({ serverJs: server }), {
      command: [process.execPath, 'server.js'],
      ready: { kind: 'log', pattern: 'listening on port \\d+' },
    });
    expect(handle.result.status).toBe('ready');
    expect(handle.result.startMs).toBeGreaterThanOrEqual(600);
    expect(handle.result.logTail).toContain('booting');
    expect(handle.result.logTail).toContain(`Server listening on port ${handle.result.port}`);
    expect(handle.getLog()).toContain('booting');
  });

  it('writes the capped log to <runDir>/app.log while the app runs', async () => {
    const handle = await start(makeRunSetup({ serverJs: "console.log('hello log'); setInterval(() => {}, 1000);" }), {
      command: [process.execPath, 'server.js'],
      ready: { kind: 'log', pattern: 'hello log' },
    });
    expect(handle.result.status).toBe('ready');
    await waitFor(() => existsSync(join(handle.runDir, 'app.log')), 5000, 'app.log');
    expect(readFileSync(join(handle.runDir, 'app.log'), 'utf8')).toContain('hello log');
  });
});

describe('startApp: failures', () => {
  it('reports exited with the exit code and the output when the app dies at startup', async () => {
    const setup = makeRunSetup({ serverJs: "console.log('about to fail'); console.error('boom on stderr'); process.exit(3);" });
    const handle = await start(setup);
    expect(handle.result.status).toBe('exited');
    expect(handle.result.exitCode).toBe(3);
    expect(handle.result.url).toBeUndefined();
    expect(handle.result.logTail).toContain('about to fail');
    expect(handle.result.logTail).toContain('boom on stderr');
    expect(existsSync(handle.runDir)).toBe(false);
    expect(pidAlive(handle.pid)).toBe(false);
  });

  it('reports the signal when the app is killed', async () => {
    const handle = await start(makeRunSetup({ serverJs: "process.kill(process.pid, 'SIGKILL'); setInterval(() => {}, 1000);" }));
    expect(handle.result.status).toBe('exited');
    expect(handle.result.exitCode).toBeNull();
    expect(handle.result.signal).toBe('SIGKILL');
  });

  it('gives start-timeout when the app never listens, and kills it', async () => {
    const setup = makeRunSetup({ serverJs: "console.log('alive but silent'); setInterval(() => {}, 1000);" });
    const handle = await start(setup, { ...httpRecipe, startTimeoutMs: 1000 });
    expect(handle.result.status).toBe('start-timeout');
    expect(handle.result.startMs).toBeGreaterThanOrEqual(1000);
    expect(handle.result.startMs).toBeLessThan(10_000);
    expect(handle.result.logTail).toContain('alive but silent');
    await waitUntilDead(handle.pid);
    expect(existsSync(handle.runDir)).toBe(false);
  });

  it('gives spawn-error when the program does not exist', async () => {
    const setup = makeRunSetup();
    const handle = await start(setup, { command: ['riron-no-such-program-xyz'], ready: { kind: 'http' } });
    expect(handle.result.status).toBe('spawn-error');
    expect(handle.result.logTail).toMatch(/ENOENT|could not start/);
    expect(existsSync(join(setup.home, 'runs')) ? readdirSync(join(setup.home, 'runs')) : []).toEqual([]);
  });

  it('resolves command[0] through the stripped PATH, not the caller PATH', async () => {
    const setup = makeRunSetup();
    const handle = track(
      await startApp({ ...setup, recipe: { command: ['node', 'server.js'], ready: { kind: 'http' }, startTimeoutMs: 3000 }, baseEnv: { PATH: '/nonexistent-dir' } }),
    );
    expect(handle.result.status).toBe('spawn-error');
  });

  it('gives deps-missing when the project has no node_modules', async () => {
    const setup = makeRunSetup({ nodeModules: false });
    const handle = await start(setup);
    expect(handle.result.status).toBe('deps-missing');
    expect(handle.result.logTail).toMatch(/node_modules/);
    expect(handle.result.url).toBeUndefined();
    expect(existsSync(join(setup.home, 'runs'))).toBe(false);
  });

  it('warns deps-mismatch but still runs when the export lockfile differs', async () => {
    const setup = makeRunSetup({
      exportFiles: { 'package-lock.json': '{"lockfileVersion":3,"new":true}' },
      projectFiles: { 'package-lock.json': '{"lockfileVersion":3}' },
    });
    const handle = await start(setup);
    expect(handle.result.status).toBe('ready');
    expect(handle.result.warnings).toEqual(['deps-mismatch: package-lock.json differs between the export and the project']);
  });

  it('retries once on another port when the app fails with EADDRINUSE', async () => {
    const stateDir = makeTempDir('riron-state-');
    const server = `
      const fs = require('fs'); const path = require('path');
      const marker = path.join(process.env.STATE_DIR, 'tried');
      if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); console.error('Error: listen EADDRINUSE: address already in use'); process.exit(1); }
      require('http').createServer((q, r) => r.end('second try')).listen(Number(process.env.PORT), '127.0.0.1');`;
    const handle = await start(makeRunSetup({ serverJs: server }), { ...httpRecipe, env: { STATE_DIR: stateDir } });
    expect(handle.result.status).toBe('ready');
    expect(handle.result.warnings.join('\n')).toMatch(/EADDRINUSE; retried once/);
    expect(await (await fetch(handle.result.url as string)).text()).toBe('second try');
  });

  it('does not retry a plain failure', async () => {
    const stateDir = makeTempDir('riron-state-');
    const server = `
      require('fs').appendFileSync(require('path').join(process.env.STATE_DIR, 'runs'), 'x');
      process.exit(2);`;
    const handle = await start(makeRunSetup({ serverJs: server }), { ...httpRecipe, env: { STATE_DIR: stateDir } });
    expect(handle.result.status).toBe('exited');
    expect(readFileSync(join(stateDir, 'runs'), 'utf8')).toBe('x');
  });

  it('stops a run that is aborted during startup', async () => {
    const setup = makeRunSetup({ serverJs: 'setInterval(() => {}, 1000);' });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 700);
    const handle = track(await startApp({ ...setup, recipe: httpRecipe, baseEnv: SECRET_BASE_ENV, signal: abort.signal }));
    expect(handle.result.status).toBe('exited');
    expect(handle.result.warnings.join('\n')).toMatch(/stopped by the caller/);
    expect(pidAlive(handle.pid)).toBe(false);
    expect(existsSync(handle.runDir)).toBe(false);
  });
});

const MEMORY_HOG = `
  const hold = [];
  const grow = () => { const b = Buffer.alloc(20 * 1024 * 1024, 1); hold.push(b); };
`;

describe('startApp: limits', () => {
  it('gives memory-limit when RSS grows past the limit before the app is ready, and the app is dead', async () => {
    const server = `${MEMORY_HOG} setInterval(grow, 100);`;
    const handle = await start(makeRunSetup({ serverJs: server }), { ...httpRecipe, memoryLimitMb: 200, startTimeoutMs: 30_000 });
    expect(handle.result.status).toBe('memory-limit');
    expect(pidAlive(handle.pid)).toBe(false);
    expect(existsSync(handle.runDir)).toBe(false);
  });

  it('reports a memory-limit kill after ready through handle.ended', async () => {
    const server = `${MEMORY_HOG}
      require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
      setTimeout(() => setInterval(grow, 100), 1500);`;
    const handle = await start(makeRunSetup({ serverJs: server }), { ...httpRecipe, memoryLimitMb: 200 });
    expect(handle.result.status).toBe('ready');
    const end = await handle.ended;
    expect(end.reason.kind).toBe('memory-limit');
    expect(end.reason.kind === 'memory-limit' && end.reason.rssMb).toBeGreaterThan(200);
    expect(pidAlive(handle.pid)).toBe(false);
    expect(existsSync(handle.runDir)).toBe(false);
    expect(await portIsFree(handle.result.port)).toBe(true);
  });

  it('counts the memory of the whole tree, not just the main process', async () => {
    const server = `
      ${MEMORY_HOG}
      if (process.argv[2] === 'child') { setInterval(grow, 100); }
      else {
        require('child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
        require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
      }`;
    const handle = await start(makeRunSetup({ serverJs: server }), { ...httpRecipe, memoryLimitMb: 200 });
    const end = await handle.ended;
    expect(end.reason.kind).toBe('memory-limit');
    expect(end.leftoverPids).toEqual([]);
  });

  it('gives time-limit when maxRunMs passes before ready', async () => {
    const handle = await start(makeRunSetup({ serverJs: 'setInterval(() => {}, 1000);' }), { ...httpRecipe, maxRunMs: 1500, startTimeoutMs: 30_000 });
    expect(handle.result.status).toBe('time-limit');
    expect(handle.result.startMs).toBeGreaterThanOrEqual(1400);
    expect(pidAlive(handle.pid)).toBe(false);
  });

  it('kills a ready app after maxRunMs and reports it through handle.ended', async () => {
    const handle = await start(makeRunSetup(), { ...httpRecipe, maxRunMs: 1500 });
    expect(handle.result.status).toBe('ready');
    const started = Date.now();
    const end = await handle.ended;
    expect(end.reason).toEqual({ kind: 'time-limit' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(pidAlive(handle.pid)).toBe(false);
    expect(existsSync(handle.runDir)).toBe(false);
    expect(await portIsFree(handle.result.port)).toBe(true);
  });

  it('reports an app that crashes after it was ready through handle.ended', async () => {
    const server = `
      require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
      setTimeout(() => { console.error('late crash'); process.exit(7); }, 1200);`;
    const handle = await start(makeRunSetup({ serverJs: server }));
    expect(handle.result.status).toBe('ready');
    const end = await handle.ended;
    expect(end.reason).toEqual({ kind: 'exited', code: 7, signal: null });
    expect(handle.getLog()).toContain('late crash');
    expect(existsSync(handle.runDir)).toBe(false);
  });
});

const TREE_FILES = {
  'server.js': `
    const fs = require('fs'); const path = require('path'); const { spawn } = require('child_process');
    const out = process.env.PIDS_DIR;
    fs.writeFileSync(path.join(out, 'server'), String(process.pid));
    spawn(process.execPath, [path.join(__dirname, 'child.js')], { stdio: 'ignore' });
    spawn(process.execPath, [path.join(__dirname, 'mid.js')], { stdio: 'ignore' });
    require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');`,
  'child.js': `
    const fs = require('fs'); const path = require('path'); const { spawn } = require('child_process');
    fs.writeFileSync(path.join(process.env.PIDS_DIR, 'child'), String(process.pid));
    spawn(process.execPath, [path.join(__dirname, 'grandchild.js')], { stdio: 'ignore' });
    setInterval(() => {}, 1000);`,
  'grandchild.js': `
    process.on('SIGTERM', () => {}); // only SIGKILL stops this one
    require('fs').writeFileSync(require('path').join(process.env.PIDS_DIR, 'grandchild'), String(process.pid));
    setInterval(() => {}, 1000);`,
  'mid.js': `
    const fs = require('fs'); const path = require('path'); const { spawn } = require('child_process');
    fs.writeFileSync(path.join(process.env.PIDS_DIR, 'mid'), String(process.pid));
    spawn(process.execPath, [path.join(__dirname, 'daemon.js')], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => process.exit(0), 2500); // parent of the daemon exits: the daemon is re-parented to pid 1
    setInterval(() => {}, 1000);`,
  'daemon.js': `
    require('fs').writeFileSync(require('path').join(process.env.PIDS_DIR, 'daemon'), String(process.pid));
    setInterval(() => {}, 1000);`,
};

describe('startApp: killing the whole process tree', () => {
  it('stop() kills children, grandchildren (even one ignoring SIGTERM) and a daemonized grandchild', async () => {
    const pidsDir = makeTempDir('riron-pids-');
    const setup = makeRunSetup({ exportFiles: TREE_FILES });
    const handle = await start(setup, { ...httpRecipe, env: { PIDS_DIR: pidsDir } });
    expect(handle.result.status).toBe('ready');

    const names = ['server', 'child', 'grandchild', 'mid', 'daemon'] as const;
    await waitFor(() => names.every((name) => existsSync(join(pidsDir, name))), 10_000, 'pid files');
    const pids = Object.fromEntries(names.map((name) => [name, Number(readFileSync(join(pidsDir, name), 'utf8'))])) as Record<(typeof names)[number], number>;
    expect(pids.server).toBe(handle.pid);

    // Wait for the daemon's parent to exit, so the daemon is only findable from earlier polls.
    await waitUntilDead(pids.mid);
    const procs = await listProcesses();
    const daemon = procs.find((proc) => proc.pid === pids.daemon);
    expect(daemon?.ppid).toBe(1);
    expect(daemon?.pgid).not.toBe(handle.pid);
    expect(procs.find((proc) => proc.pid === pids.grandchild)?.pgid).toBe(handle.pid);

    const end = await handle.stop();
    expect(end.leftoverPids).toEqual([]);
    for (const name of ['server', 'child', 'grandchild', 'daemon'] as const) {
      await waitUntilDead(pids[name], 3000);
    }
    expect(await portIsFree(handle.result.port)).toBe(true);
    expect(existsSync(handle.runDir)).toBe(false);
  }, 60_000);
});

describe('startApp: the run copy', () => {
  it('runs in a copy with the files and node_modules; the app cannot change the export or the project', async () => {
    const setup = makeRunSetup({ exportFiles: { 'data/seed.txt': 'seed' } });
    const before = { exp: listFiles(setup.exportDir), project: listFiles(setup.projectRoot) };
    const handle = await start(setup);
    expect(handle.result.status).toBe('ready');

    expect(handle.appRoot).toBe(join(handle.runDir, 'app'));
    expect(readFileSync(join(handle.appRoot, 'data/seed.txt'), 'utf8')).toBe('seed');
    expect(await (await fetch(`${handle.result.url}/mod`)).text()).toBe('fake-mod-loaded'); // require('fake-mod') worked
    expect(await (await fetch(`${handle.result.url}/write`)).text()).toBe('written');
    expect(existsSync(join(handle.appRoot, 'written-by-app.txt'))).toBe(true);

    expect(listFiles(setup.exportDir)).toEqual(before.exp);
    expect(listFiles(setup.projectRoot)).toEqual(before.project);
    expect(existsSync(join(setup.exportDir, 'written-by-app.txt'))).toBe(false);
    expect(existsSync(join(setup.projectRoot, 'written-by-app.txt'))).toBe(false);

    await handle.stop();
    expect(existsSync(handle.runDir)).toBe(false);
    expect(listFiles(setup.exportDir)).toEqual(before.exp);
    expect(listFiles(setup.projectRoot)).toEqual(before.project);
  });

  it('runs in recipe.cwd inside the copy', async () => {
    const server = `require('http').createServer((q, r) => r.end(process.cwd())).listen(Number(process.env.PORT), '127.0.0.1');`;
    const setup = makeRunSetup({ exportFiles: { 'apps/web/server.js': server } });
    mkdirSync(join(setup.exportDir, 'apps/web'), { recursive: true });
    const handle = await start(setup, { ...httpRecipe, cwd: 'apps/web' });
    expect(handle.result.status).toBe('ready');
    const cwd = await (await fetch(handle.result.url as string)).text();
    expect(cwd.endsWith(join(handle.runDir, 'app', 'apps/web'))).toBe(true);
  });
});
