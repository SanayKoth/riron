import { commitAll, createRepo, writeRepoFile } from './git.js';

/** A dependency-free app with a tiny local router, a bin, and a committed (reference) state. */
export const SERVER_JS = `
const http = require('http');
const routes = [];
const app = { get(path, handler) { routes.push({ path, handler }); } };
const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const match = (pattern, url) => {
  const p = pattern.split('/');
  const u = url.split('/');
  if (p.length !== u.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(u[i]);
    else if (p[i] !== u[i]) return null;
  }
  return params;
};
const USERS = [{ id: 'u-7', name: 'Ann' }, { id: 'u-9', name: 'Bob' }];
app.get('/todos', (req, res) =>
  send(res, 200, { generatedAt: new Date().toISOString(), requestId: Math.random().toString(36).slice(2, 10), items: ['a', 'b', 'c'] }));
app.get('/health', (req, res) => send(res, 200, { ok: true }));
app.get('/users', (req, res) => send(res, 200, USERS));
app.get('/users/:id', (req, res, params) => {
  const user = USERS.find((x) => x.id === params.id);
  if (user) send(res, 200, user);
  else send(res, 404, { error: 'no such user' });
});
app.get('/redirect', (req, res) => {
  res.writeHead(302, { location: 'http://127.0.0.1:' + process.env.PORT + '/todos' });
  res.end();
});
http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  for (const route of routes) {
    const params = req.method === 'GET' ? match(route.path, url) : null;
    if (params) return route.handler(req, res, params);
  }
  send(res, 404, 'not found', 'text/plain');
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

export const CLI_JS = `#!/usr/bin/env node
const arg = process.argv[2];
if (arg === '--version') console.log('1.0.0');
else if (arg === 'where') console.log(__filename);
else console.log('usage: fixture-cli [--version|where]');
`;

export const PACKAGE_JSON = '{"name":"fixture-app","version":"1.0.0","bin":{"fixture-cli":"cli.js"}}';
export const fixtureRecipe = { command: [process.execPath, 'server.js'], ready: { kind: 'http' as const }, startTimeoutMs: 30_000 };

export function makeFixture(): string {
  const repo = createRepo();
  writeRepoFile(repo, '.gitignore', 'node_modules/\n');
  writeRepoFile(repo, 'package.json', PACKAGE_JSON);
  writeRepoFile(repo, 'server.js', SERVER_JS);
  writeRepoFile(repo, 'cli.js', CLI_JS);
  commitAll(repo, 'init');
  writeRepoFile(repo, 'node_modules/fake-mod/index.js', 'module.exports = 1;\n'); // ignored; run copies need a node_modules
  return repo;
}

