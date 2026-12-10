import { readFileSync } from 'node:fs';
import type { Probe } from '../../src/index.js';
import { commitAll, createRepo, writeRepoFile } from './git.js';
import { CLI_JS, PACKAGE_JSON } from './probe-fixture.js';

export interface VersionOptions {
  /** Paths at which the app exits at once (the request gets a dropped connection). */
  crash?: string[];
  /** Paths that answer 500 (the app keeps running). */
  fail500?: string[];
  /** Paths that answer only after this many ms. */
  slow?: Record<string, number>;
  /** Appends one JSON line per request (`pid`, `method`, `url`) to this file, outside the run copy. */
  logFile?: string;
  /** Counts starts in this file, outside the run copy (every run copy is fresh, so a marker inside it would not survive). */
  startFile?: string;
  /** From this start number (1-based) on, the app exits at once and never listens. */
  failStartFrom?: number;
  /** From this start number on, the app waits this long before it listens. */
  slowStartFrom?: { start: number; ms: number };
}

/**
 * An app with in-memory state: `POST /items` adds `{ id }`, `GET /items` lists, `GET /items/:id`
 * finds one (404 when missing). Everything else answers 200 with its path. The two versions of a
 * test differ only by these options.
 */
export function restartServer(options: VersionOptions = {}): string {
  return `
const http = require('http');
const fs = require('fs');
const OPTIONS = ${JSON.stringify(options)};
let startNumber = 0;
if (OPTIONS.startFile) {
  try { startNumber = Number(fs.readFileSync(OPTIONS.startFile, 'utf8')); } catch {}
  startNumber += 1;
  fs.writeFileSync(OPTIONS.startFile, String(startNumber));
  fs.appendFileSync(OPTIONS.startFile + '.pids', process.pid + '\\n');
}
if (OPTIONS.failStartFrom && startNumber >= OPTIONS.failStartFrom) process.exit(1);
const items = [];
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (OPTIONS.logFile) fs.appendFileSync(OPTIONS.logFile, JSON.stringify({ pid: process.pid, method: req.method, url }) + '\\n');
  if ((OPTIONS.crash || []).includes(url)) process.exit(3);
  if ((OPTIONS.fail500 || []).includes(url)) return send(res, 500, { error: 'planted failure' });
  const delay = (OPTIONS.slow || {})[url];
  const reply = () => {
    if (req.method === 'POST' && url === '/items') {
      let body = '';
      req.on('data', (c) => (body += c));
      return req.on('end', () => { const item = JSON.parse(body); items.push(item); send(res, 201, item); });
    }
    if (url === '/items') return send(res, 200, items);
    const one = /^\\/items\\/(.+)$/.exec(url);
    if (one) {
      const item = items.find((x) => x.id === decodeURIComponent(one[1]));
      return item ? send(res, 200, item) : send(res, 404, { error: 'not found' });
    }
    send(res, 200, { path: url });
  };
  if (delay) setTimeout(reply, delay); else reply();
});
const listen = () => server.listen(Number(process.env.PORT), '127.0.0.1');
if (OPTIONS.slowStartFrom && startNumber >= OPTIONS.slowStartFrom.start) setTimeout(listen, OPTIONS.slowStartFrom.ms); else listen();
`;
}

export const getProbe = (path: string, extra: Record<string, unknown> = {}): Probe =>
  ({ id: `file:GET:${path}`, kind: 'http', source: 'file', request: { method: 'GET', path }, ...extra }) as Probe;

export const postItem = (id: string): Probe =>
  ({ id: `file:POST:/items:${id}`, kind: 'http', source: 'file', request: { method: 'POST', path: '/items', body: { json: { id } } } }) as Probe;

export const versionProbe: Probe = { id: 'file:cli:version', kind: 'cli', source: 'file', command: { bin: 'fixture-cli', args: ['--version'] } };

/** A repo whose commit holds the reference app; the working tree holds the new version. */
export function makeRestartRepo(reference: VersionOptions, next: VersionOptions): string {
  const repo = createRepo();
  writeRepoFile(repo, '.gitignore', 'node_modules/\n');
  writeRepoFile(repo, 'package.json', PACKAGE_JSON);
  writeRepoFile(repo, 'server.js', restartServer(reference));
  writeRepoFile(repo, 'cli.js', CLI_JS);
  commitAll(repo, 'init');
  writeRepoFile(repo, 'node_modules/fake-mod/index.js', 'module.exports = 1;\n');
  writeRepoFile(repo, 'server.js', restartServer(next));
  return repo;
}

export const readJsonLines = <T>(file: string): T[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as T);
