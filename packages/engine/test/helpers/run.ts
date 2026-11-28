import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';
import { listProcesses, readProcessCommand } from '../../src/run/process.js';
import type { AppHandle } from '../../src/run/index.js';
import { makeTempDir } from './git.js';

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/** A small dependency-free HTTP app. `/env` echoes process.env, `/mod` requires a fake module. */
export const HTTP_SERVER_JS = `
const http = require('http');
const fs = require('fs');
http.createServer((req, res) => {
  if (req.url === '/env') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(process.env));
  }
  if (req.url === '/mod') return res.end(require('fake-mod').name);
  if (req.url === '/write') { fs.writeFileSync('written-by-app.txt', 'x'); return res.end('written'); }
  res.end('hello from fixture');
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

export const FAKE_MODULE_FILES = {
  'node_modules/fake-mod/package.json': '{"name":"fake-mod","version":"1.0.0","main":"index.js"}',
  'node_modules/fake-mod/index.js': "module.exports = { name: 'fake-mod-loaded' };",
};

export interface RunSetup {
  home: string;
  exportDir: string;
  projectRoot: string;
}

/**
 * Temp home, export and project folders. The export holds `server.js` (plus `exportFiles`);
 * the project holds a fake node_modules unless `nodeModules` is false.
 */
export function makeRunSetup(
  options: { serverJs?: string; exportFiles?: Record<string, string>; projectFiles?: Record<string, string>; nodeModules?: boolean } = {},
): RunSetup {
  const home = makeTempDir('riron-home-');
  const exportDir = makeTempDir('riron-export-');
  const projectRoot = makeTempDir('riron-project-');
  writeFiles(exportDir, { 'server.js': options.serverJs ?? HTTP_SERVER_JS, 'package.json': '{"name":"fixture"}', ...options.exportFiles });
  writeFiles(projectRoot, {
    'package.json': '{"name":"fixture"}',
    ...(options.nodeModules === false ? {} : FAKE_MODULE_FILES),
    ...options.projectFiles,
  });
  return { home, exportDir, projectRoot };
}

export const SECRET_BASE_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  ANTHROPIC_API_KEY: 'sk-test-anthropic-secret',
  AWS_SECRET_ACCESS_KEY: 'test-aws-secret',
  GITHUB_TOKEN: 'ghp_test_github_secret',
};

const handles: AppHandle[] = [];

/** Registers a handle so it is stopped after the test even if an assertion failed. */
export function track(handle: AppHandle): AppHandle {
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.stop()));
});

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export const waitUntilDead = (pid: number, timeoutMs = 10_000) =>
  waitFor(() => !pidAlive(pid), timeoutMs, `pid ${pid} to die`);

/** True if nothing is listening on the port any more. */
export function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

export { listProcesses, readProcessCommand };
