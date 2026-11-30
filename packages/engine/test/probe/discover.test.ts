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
