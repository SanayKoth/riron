import { describe, expect, it } from 'vitest';
import { discoverTargets, nextRoutePath, toPosixPath, unionTargets } from '../../src/probe/discover.js';
import { makeTempDir } from '../helpers/git.js';
import { writeFiles } from '../helpers/run.js';

function discover(files: Record<string, string>) {
  const dir = makeTempDir('riron-discover-');
  writeFiles(dir, files);
  return discoverTargets(dir);
}
const keys = (targets: ReturnType<typeof discover>) => targets.routes.map((r) => `${r.method} ${r.path}`).sort();

describe('discoverTargets: Express-style routes', () => {
  it('finds app.get, router.post and fastify.get, with file and line', () => {
    const targets = discover({
      'src/server.js': [
        "const app = require('express')();",
        "app.get('/a', (req, res) => res.end());",
        'router.post("/b", handler);',
        "fastify.get('/z', async () => 1);",
        "app.delete('/todos/:id', h);",
        "app.all('/any', h);",
        "app.patch('/p', h); app.put('/q', h);",
      ].join('\n'),
    });
    expect(keys(targets)).toEqual(['ALL /any', 'DELETE /todos/:id', 'GET /a', 'GET /z', 'PATCH /p', 'POST /b', 'PUT /q']);
    expect(targets.routes.find((r) => r.path === '/a')).toMatchObject({ file: 'src/server.js', line: 2, framework: 'express' });
    expect(targets.routes.find((r) => r.path === '/b')?.line).toBe(3);
  });

  it('finds a template literal without ${ and skips one with ${', () => {
    const targets = discover({
      'a.js': 'app.get(`/plain`, h);\napp.get(`/dyn/${id}`, h);\n',
    });
    expect(keys(targets)).toEqual(['GET /plain']);
  });

  it('ignores calls that are not paths (map.get("key")) and de-duplicates', () => {
    const targets = discover({
      'a.js': "const v = map.get('key'); headers.get('content-type');\napp.get('/x', h);",
      'b.ts': "app.get('/x', h);",
    });
    expect(keys(targets)).toEqual(['GET /x']);
  });

  it('known limitation: a commented-out route is still found', () => {
    const targets = discover({ 'a.js': "// app.get('/old', h);\n" });
    expect(keys(targets)).toEqual(['GET /old']);
  });

  it('warns about mounted routers instead of resolving them', () => {
    const targets = discover({ 'a.js': "app.use('/api', apiRouter);\napp.use('/static', express.static('public'));\n" });
    expect(targets.warnings).toHaveLength(1);
    expect(targets.warnings[0]).toContain('a.js:1');
    expect(targets.warnings[0]).toContain('"/api"');
  });

  it('skips node_modules, .next, .git, build output and files over 512 KB', () => {
    const targets = discover({
      'node_modules/x/index.js': "app.get('/in-node-modules', h);",
      '.next/server.js': "app.get('/in-next', h);",
      '.git/hook.js': "app.get('/in-git', h);",
      'dist/a.js': "app.get('/in-dist', h);",
      'build/a.js': "app.get('/in-build', h);",
      'out/a.js': "app.get('/in-out', h);",
      'coverage/a.js': "app.get('/in-coverage', h);",
      'big.js': `${' '.repeat(513 * 1024)}app.get('/too-big', h);`,
      'ok.js': "app.get('/ok', h);",
    });
    expect(keys(targets)).toEqual(['GET /ok']);
  });
});

describe('discoverTargets: mounted routers', () => {
  const ROUTER_FILE = [
    "const express = require('express');",
    'const router = express.Router();',
    "router.get('/', (req, res) => res.json([]));",
    "router.get('/:id', (req, res) => res.json({}));",
    "router.post('/', (req, res) => res.status(201).end());",
    'module.exports = router;',
  ].join('\n');
  const notResolved = (targets: ReturnType<typeof discover>) => targets.warnings.filter((w) => w.includes('not resolved'));

  it('prefixes only the routes of a same-file router and keeps the others as written', () => {
    const targets = discover({
      'server.js': [
        "const express = require('express');",
        'const app = express();',
        'const todos = express.Router();',
        "todos.get('/', h);",
        "todos.get('/:id', h);",
        "app.get('/health', h);",
        "app.use('/todos', todos);",
      ].join('\n'),
    });
    expect(keys(targets)).toEqual(['GET /health', 'GET /todos', 'GET /todos/:id']);
    expect(notResolved(targets)).toEqual([]);
  });

  it('recognises Router() and express.Router({...}) as same-file routers', () => {
    const targets = discover({
      'a.js': "const a = Router();\nconst b = express.Router({ mergeParams: true });\na.get('/x', h);\nb.get('/y', h);\napp.use('/a', a);\napp.use('/b', b);\n",
    });
    expect(keys(targets)).toEqual(['GET /a/x', 'GET /b/y']);
  });

  it('prefixes every route of a required router file, and only with the prefix', () => {
    const targets = discover({
      'server.js': "const todosRouter = require('./routes/todos');\napp.get('/health', h);\napp.use('/todos', todosRouter);\n",
      'routes/todos.js': ROUTER_FILE,
    });
    expect(keys(targets)).toEqual(['GET /health', 'GET /todos', 'GET /todos/:id', 'POST /todos']);
    expect(targets.routes.find((r) => r.path === '/todos/:id')).toMatchObject({ file: 'routes/todos.js', line: 4 });
    expect(notResolved(targets)).toEqual([]);
  });

  it('resolves an ESM default import, a namespace import, a directory index and an inline require', () => {
    const targets = discover({
      'server.mjs': [
        "import todos from './routes/todos.js';",
        "import * as things from './routes/things';",
        "app.use('/todos', todos);",
        "app.use('/things', things);",
        "app.use('/inline', require('./routes/inline'));",
        "app.use('/dir', require('./routes/dir'));",
      ].join('\n'),
      'routes/todos.js': "export default router;\nrouter.get('/a', h);\n",
      'routes/things.ts': "router.get('/b', h);\n",
      'routes/inline.cjs': "router.get('/c', h);\n",
      'routes/dir/index.js': "router.get('/d', h);\n",
    });
    expect(keys(targets)).toEqual(['GET /dir/d', 'GET /inline/c', 'GET /things/b', 'GET /todos/a']);
    expect(notResolved(targets)).toEqual([]);
  });

  it('mounts with no path at the root, and a file mounted twice gives both sets of routes', () => {
    const targets = discover({
      'server.js': "const r = require('./r');\nconst s = require('./s');\napp.use(r);\napp.use('/v1', s);\napp.use('/v2', s);\n",
      'r.js': "router.get('/root', h);\nrouter.get('/', h);\n",
      's.js': "router.get('/x', h);\n",
    });
    expect(keys(targets)).toEqual(['GET /', 'GET /root', 'GET /v1/x', 'GET /v2/x']);
  });

  it('composes nested mounts, and ends a cycle between two router files', () => {
    const nested = discover({
      'server.js': "const api = require('./api');\napp.use('/api', api);\n",
      'api.js': "const todos = require('./todos');\nrouter.use('/todos', todos);\nrouter.get('/ping', h);\n",
      'todos.js': "router.get('/', h);\nrouter.get('/:id', h);\n",
    });
    expect(keys(nested)).toEqual(['GET /api/ping', 'GET /api/todos', 'GET /api/todos/:id']);

    const cyclic = discover({
      'a.js': "const b = require('./b');\nrouter.use('/b', b);\nrouter.get('/from-a', h);\n",
      'b.js': "const a = require('./a');\nrouter.use('/a', a);\nrouter.get('/from-b', h);\n",
    });
    expect(cyclic.routes.length).toBeGreaterThan(0);
    expect(cyclic.warnings.some((w) => w.includes('cycle'))).toBe(true);

    const rooted = discover({
      'server.js': "app.use('/r', require('./a'));\n",
      'a.js': "const b = require('./b');\nrouter.use('/b', b);\nrouter.get('/from-a', h);\n",
      'b.js': "const a = require('./a');\nrouter.use('/a', a);\nrouter.get('/from-b', h);\n",
    });
    expect(keys(rooted)).toContain('GET /r/from-a');
  });

  it('stops composing prefixes after three levels of files', () => {
    const targets = discover({
      'root.js': "app.use('/1', require('./a'));\n",
      'a.js': "router.use('/2', require('./b'));\n",
      'b.js': "router.use('/3', require('./c'));\n",
      'c.js': "router.use('/4', require('./d'));\n",
      'd.js': "router.get('/leaf', h);\n",
    });
    expect(keys(targets)).toEqual(['GET /2/3/4/leaf']);
    expect(targets.warnings.some((w) => w.includes('deeper than 3'))).toBe(true);
  });

  it('resolves Fastify register with a prefix to a default-imported plugin file', () => {
    const targets = discover({
      'server.js': [
        "import noteRoutes from './routes/notes.js';",
        "import headersPlugin from './lib/headers.js';",
        "await app.register(headersPlugin);",
        "app.get('/health', async () => 1);",
        "await app.register(noteRoutes, { prefix: '/notes' });",
      ].join('\n'),
      'routes/notes.js': [
        'export default async function noteRoutes(app) {',
        "  app.get('/', async () => []);",
        "  app.get('/:slug', async () => ({}));",
        "  app.post('/', async () => ({}));",
        '}',
      ].join('\n'),
      'lib/headers.js': 'export default function headers() {}',
    });
    expect(keys(targets)).toEqual(['GET /health', 'GET /notes', 'GET /notes/:slug', 'POST /notes']);
    expect(targets.warnings).toEqual([]);
  });

  it('resolves a Fastify plugin required from a multi-line register call', () => {
    const targets = discover({
      'server.js': "const plugin = require('./plugin');\nfastify.register(plugin, {\n  prefix: \"/p\",\n});\n",
      'plugin.js': "fastify.get('/x', h);\n",
    });
    expect(keys(targets)).toEqual(['GET /p/x']);
  });

  it('keeps bare routes and warns when a mount cannot be resolved', () => {
    const targets = discover({
      'server.js': [
        "const pkgRouter = require('some-package');",
        "app.use('/pkg', pkgRouter);",
        "app.use('/inline-pkg', require('other-package'));",
        "app.use('/missing', require('./missing'));",
        "app.use(`${base}/x`, require('./x'));",
        'app.use(PREFIX, apiRouter);',
        "async function plugin(app) { app.get('/inside', h); }",
        "app.register(plugin, { prefix: '/same-file' });",
        "app.register(require('pkg-plugin'), { prefix: '/pkg-plugin' });",
        'app.register(plugin, { prefix: somePrefix });',
        "app.register(plugin);",
        "app.register(plugin, { logLevel: 'info' });",
      ].join('\n'),
      'x.js': "router.get('/xroute', h);\n",
    });
    expect(keys(targets)).toEqual(['GET /inside', 'GET /xroute']);
    const warnings = targets.warnings.join('\n');
    expect(warnings).toContain('server.js:2: router mounted at "/pkg" is not resolved');
    expect(warnings).toContain('server.js:3: router mounted at "/inline-pkg" is not resolved');
    expect(warnings).toContain('server.js:4: router mounted at "/missing" is not resolved');
    expect(warnings).toContain('server.js:5: router mounted at a computed prefix');
    expect(warnings).toContain('server.js:6: router mounted at a computed prefix (PREFIX) is not resolved');
    expect(warnings).toContain('server.js:8: plugin registered with prefix "/same-file" is not resolved');
    expect(warnings).toContain('server.js:9: plugin registered with prefix "/pkg-plugin" is not resolved');
    expect(warnings).toContain('server.js:10: plugin registered with a computed prefix is not resolved');
    expect(targets.warnings).toHaveLength(8);
  });

  it('does not resolve outside the project or into skipped folders', () => {
    const targets = discover({
      'server.js': "app.use('/up', require('../outside'));\napp.use('/nm', require('./node_modules/x/index'));\n",
      'node_modules/x/index.js': "router.get('/in-node-modules', h);\n",
    });
    expect(keys(targets)).toEqual([]);
    expect(targets.warnings).toHaveLength(2);
  });

  it('joins paths without a trailing slash or a double slash', () => {
    const targets = discover({
      'server.js': [
        "const slash = require('./slash');",
        "const root = require('./root');",
        "app.use('/trail/', slash);",
        "app.use('/', root);",
        "app.use('', root);",
      ].join('\n'),
      'slash.js': "router.get('/', h);\nrouter.get('/:id', h);\nrouter.get('/deep/', h);\n",
      'root.js': "router.get('/', h);\nrouter.get('/:id', h);\n",
    });
    expect(keys(targets)).toEqual(['GET /', 'GET /:id', 'GET /trail', 'GET /trail/:id', 'GET /trail/deep']);
  });
});

describe('discoverTargets: Next.js', () => {
  it('reads the app router: pages, route groups, params and route.ts methods', () => {
    const targets = discover({
      'app/page.tsx': 'export default function Home() {}',
      'app/(marketing)/about/page.jsx': 'export default function About() {}',
      'app/blog/[id]/page.tsx': 'export default function P() {}',
      'app/docs/[...slug]/page.tsx': 'export default function P() {}',
      'app/shop/[[...cat]]/page.tsx': 'export default function P() {}',
      'app/layout.tsx': 'export default function L() {}',
      'app/api/items/[id]/route.ts': 'export async function GET() {}\nexport const POST = async () => {};\nfunction helper() {}\n',
    });
    expect(targets.pages.map((p) => p.path).sort()).toEqual(['/', '/about', '/blog/:id', '/docs/:slug', '/shop/:cat']);
    expect(keys(targets)).toEqual(['GET /api/items/:id', 'POST /api/items/:id']);
    expect(targets.routes[0]).toMatchObject({ framework: 'next-app', file: 'app/api/items/[id]/route.ts' });
  });

  it('reads src/app and the pages router, with pages/api as GET routes', () => {
    const targets = discover({
      'src/app/hello/page.tsx': 'x',
      'pages/index.js': 'x',
      'pages/users/[id].tsx': 'x',
      'pages/users/index.tsx': 'x',
      'pages/_app.tsx': 'x',
      'pages/_document.tsx': 'x',
      'pages/_error.tsx': 'x',
      'pages/api/ping.ts': 'export default function handler() {}',
      'pages/api/users/[id].ts': 'x',
      'src/pages/extra.tsx': 'x',
    });
    expect(targets.pages.map((p) => p.path).sort()).toEqual(['/', '/extra', '/hello', '/users', '/users/:id']);
    expect(keys(targets)).toEqual(['GET /api/ping', 'GET /api/users/:id']);
  });

  it('builds paths from segments, also when given a relative path with backslashes', () => {
    expect(nextRoutePath('(g)\\blog\\[id]\\page.tsx', 'app')).toBe('/blog/:id');
    expect(nextRoutePath('docs\\[...slug]\\page.tsx', 'app')).toBe('/docs/:slug');
    expect(nextRoutePath('users\\[[...rest]]\\route.ts', 'app')).toBe('/users/:rest');
    expect(nextRoutePath('users\\index.tsx', 'pages')).toBe('/users');
    expect(nextRoutePath('index.tsx', 'pages')).toBe('/');
    expect(toPosixPath('a\\b/c')).toBe('a/b/c');
  });
});

describe('discoverTargets: bins and union', () => {
  it('reads package.json bin as a string (named after the package) and as an object', () => {
    const asString = discover({ 'package.json': '{"name":"@scope/tool","bin":"./cli.js"}' });
    expect(asString.bins).toEqual([{ name: 'tool', file: 'cli.js' }]);
    const asObject = discover({ 'package.json': '{"name":"x","bin":{"b":"bin/b.js","a":"./bin/a.js"}}' });
    expect(asObject.bins).toEqual([
      { name: 'a', file: 'bin/a.js' },
      { name: 'b', file: 'bin/b.js' },
    ]);
  });

  it('tags targets by where they were found', () => {
    const reference = discover({ 'a.js': "app.get('/both', h); app.get('/old', h);", 'package.json': '{"name":"x","bin":"a.js"}' });
    const next = discover({ 'a.js': "app.get('/both', h); app.get('/new', h);", 'package.json': '{"name":"x","bin":"a.js"}' });
    const union = unionTargets(reference, next);
    const tags = Object.fromEntries(union.routes.map((r) => [r.path, r.foundIn]));
    expect(tags).toEqual({ '/both': 'both', '/old': 'reference', '/new': 'new' });
    expect(union.bins[0]?.foundIn).toBe('both');
  });
});

describe('discoverTargets: test files are not probe targets', () => {
  it('skips *.test.* and *.spec.* files, __tests__, and test/tests folders, but keeps a /test page in a Next.js router', () => {
    const targets = discover({
      'server.js': "app.get('/real', h);\n",
      'server.test.js': "client.get('/fake-test-file', h);\n",
      'api.spec.ts': "client.get('/fake-spec-file', h);\n",
      '__tests__/client.js': "client.get('/fake-dunder', h);\n",
      'test/helpers.js': "client.get('/fake-test-dir', h);\n",
      'tests/e2e.js': "client.get('/fake-tests-dir', h);\n",
      'src/deep/__tests__/x.js': "client.get('/fake-nested-dunder', h);\n",
      'src/deep/test/y.js': "client.get('/fake-nested-test', h);\n",
      'pages/test/index.tsx': 'export default function T() { return null; }\n',
      'pages/about.test.tsx': 'export default function T() { return null; }\n',
    });
    expect(keys(targets)).toEqual(['GET /real']);
    expect(targets.pages.map((p) => p.path)).toEqual(['/test']);
  });

  it('keeps test and tests folders inside app/, src/app/ and src/pages/', () => {
    const page = 'export default function P() { return null; }\n';
    const targets = discover({
      'app/tests/page.tsx': page,
      'src/app/test/page.tsx': page,
      'src/pages/tests/index.tsx': page,
    });
    expect(targets.pages.map((p) => p.path).sort()).toEqual(['/test', '/tests']);
  });
});
