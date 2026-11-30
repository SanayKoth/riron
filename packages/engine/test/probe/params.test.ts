import { describe, expect, it } from 'vitest';
import type { HttpProbe } from '../../src/probe/format.js';
import { extractParamValue, bindParams } from '../../src/probe/run.js';
import type { Observation } from '../../src/probe/run.js';

const probe = (path: string, params: string[]): HttpProbe => ({
  id: `probe:${path}`,
  kind: 'http',
  source: 'generated:route',
  request: { method: 'GET', path },
  params,
});
const get = (probeId: string, path: string, json: unknown, status = 200): Observation => ({
  probeId,
  kind: 'http',
  method: 'GET',
  path,
  status,
  json,
  durationMs: 1,
  log: [],
});

describe('bindParams', () => {
  it('picks the id from an earlier GET /todos body for /todos/:id', () => {
    const bound = bindParams(probe('/todos/:id', ['id']), [get('g-todos', '/todos', [{ id: 7 }, { id: 8 }])]);
    expect(bound.path).toBe('/todos/7');
    expect(bound.bindings).toEqual([{ probeId: 'probe:/todos/:id', param: 'id', value: '7', from: 'g-todos' }]);
  });

  it('prefers the prefix match over another, more recent GET', () => {
    const bound = bindParams(probe('/todos/:id', ['id']), [
      get('g-todos', '/todos', { items: [{ id: 'a-1' }] }),
      get('g-users', '/users', [{ id: 99 }]),
    ]);
    expect(bound.path).toBe('/todos/a-1');
    expect(bound.bindings[0]?.from).toBe('g-todos');
  });

  it('uses any earlier GET (most recent first) when no prefix fits', () => {
    const bound = bindParams(probe('/items/:id', ['id']), [get('old', '/a', { id: 1 }), get('new', '/b', { id: 2 })]);
    expect(bound.bindings[0]).toMatchObject({ value: '2', from: 'new' });
  });

  it('handles todoId / todo_id naming and the base name without the Id suffix', () => {
    expect(extractParamValue([{ id: 1, todo_id: 42 }], 'todoId')).toBe('42');
    expect(extractParamValue({ data: [{ todoId: 'x9', id: 1 }] }, 'todo_id')).toBe('x9');
    expect(extractParamValue({ todo: 5, id: 1 }, 'todoId')).toBe('5');
    expect(extractParamValue([{ _id: 'abc' }], 'userId')).toBe('abc');
    expect(extractParamValue({ id: 1.5, other: true, name: 'n' }, 'id')).toBeNull();
  });

  it('takes the first value in document order and URL-encodes it', () => {
    expect(extractParamValue({ a: { id: 'first' }, b: { id: 'second' } }, 'id')).toBe('first');
    const bound = bindParams(probe('/files/:name', ['name']), [get('g', '/files', [{ name: 'my file/ü' }])]);
    expect(bound.path).toBe(`/files/${encodeURIComponent('my file/ü')}`);
  });

  it('falls back to 1 with from: fallback; ignores failed or non-JSON responses', () => {
    const bound = bindParams(probe('/todos/:id', ['id']), [get('bad', '/todos', [{ id: 5 }], 404), { ...get('x', '/y', undefined) }]);
    expect(bound.path).toBe('/todos/1');
    expect(bound.bindings).toEqual([{ probeId: 'probe:/todos/:id', param: 'id', value: '1', from: 'fallback' }]);
  });

  it('binds several params left to right and keeps the query', () => {
    const bound = bindParams(probe('/users/:userId/posts/:postId?x=1', ['userId', 'postId']), [
      get('u', '/users', [{ id: 3 }]),
      get('p', '/users/3/posts', [{ id: 'p-9' }]),
    ]);
    expect(bound.path).toBe('/users/3/posts/p-9?x=1');
    expect(bound.bindings.map((b) => [b.param, b.value, b.from])).toEqual([
      ['userId', '3', 'u'],
      ['postId', 'p-9', 'p'],
    ]);
  });
});
