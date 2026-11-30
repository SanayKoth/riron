import { describe, expect, it } from 'vitest';
import type { Targets } from '../../src/probe/discover.js';
import { generateProbes } from '../../src/probe/generate.js';
import { validateProbe } from '../../src/probe/format.js';

const route = (method: string, path: string, foundIn?: 'reference' | 'new' | 'both') =>
  ({ method, path, file: 'a.js', line: 1, framework: 'express', ...(foundIn ? { foundIn } : {}) }) as Targets['routes'][number];
const targets = (partial: Partial<Targets>): Targets => ({ routes: [], pages: [], bins: [], warnings: [], ...partial });

describe('generateProbes', () => {
  const sample = targets({
    routes: [
      route('DELETE', '/todos/:id'),
      route('POST', '/todos'),
      route('GET', '/todos/:id'),
      route('GET', '/todos'),
      route('PUT', '/todos/:id'),
      route('PATCH', '/todos/:id'),
      route('ALL', '/any'),
    ],
    pages: [{ path: '/blog/:slug', file: 'app/blog/[...slug]/page.tsx', framework: 'next-app' }],
    bins: [{ name: 'tool', file: 'cli.js' }],
  });

  it('puts GETs first, then CLI, then writing methods; adds the not-found probe', () => {
    const { probes } = generateProbes(sample);
    const labels = probes.map((p) => (p.kind === 'http' ? `${p.request.method} ${p.request.path}` : `cli ${p.command.args.join(' ')}`));
    expect(labels).toEqual([
      'GET /any',
      'GET /blog/:slug',
      'GET /todos',
      'GET /todos/:id',
      'GET /riron-probe-not-found',
      'cli --help',
      'cli --version',
      'POST /todos',
      'DELETE /todos/:id',
      'PATCH /todos/:id',
      'PUT /todos/:id',
    ]);
  });

  it('keeps params as :name segments with params set, and sends {} to POST/PUT/PATCH', () => {
    const { probes } = generateProbes(sample);
    const find = (method: string, path: string) =>
      probes.find((p) => p.kind === 'http' && p.request.method === method && p.request.path === path);
    expect(find('GET', '/todos/:id')).toMatchObject({ params: ['id'], source: 'generated:route' });
    expect(find('GET', '/blog/:slug')).toMatchObject({ params: ['slug'], source: 'generated:page' });
    expect(find('GET', '/todos')).not.toHaveProperty('params');
    expect(find('POST', '/todos')).toMatchObject({ request: { body: { json: {} } } });
    expect(find('DELETE', '/todos/:id')).not.toHaveProperty('request.body');
    expect(find('GET', '/riron-probe-not-found')).toMatchObject({ source: 'generated:notfound' });
    for (const probe of probes) expect(() => validateProbe(probe)).not.toThrow();
  });

  it('is deterministic: stable ids and order across calls and input order', () => {
    const a = generateProbes(sample);
    const b = generateProbes({ ...sample, routes: [...sample.routes].reverse() });
    expect(b.probes.map((p) => p.id)).toEqual(a.probes.map((p) => p.id));
    expect(new Set(a.probes.map((p) => p.id)).size).toBe(a.probes.length);
    expect(generateProbes(sample)).toEqual(a);
  });

  it('cuts to maxProbes keeping GETs first, and says how many were dropped', () => {
    const { probes, warnings } = generateProbes(sample, { maxProbes: 6 });
    expect(probes).toHaveLength(6);
    expect(probes.filter((p) => p.kind === 'http' && p.request.method !== 'GET')).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('5 probes dropped')]);
    expect(generateProbes(sample, { maxProbes: 100 }).warnings).toEqual([]);
  });

  it('records where each probe target was found', () => {
    const { probes, origins } = generateProbes(targets({ routes: [route('GET', '/n', 'new'), route('GET', '/r', 'reference')] }));
    const id = (path: string) => probes.find((p) => p.kind === 'http' && p.request.path === path)?.id as string;
    expect(origins[id('/n')]).toBe('new');
    expect(origins[id('/r')]).toBe('reference');
    expect(origins[id('/riron-probe-not-found')]).toBe('both');
  });
});
