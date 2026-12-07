'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readSeed, withServer, startServer, sleep } = require('./helpers');

describe('read-only routes (one shared server, nothing here changes data)', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(async () => { if (server) await server.stop(); });

  // GET /health answers 200 with {"status":"ok"}
  test('GET /health reports ok', async () => {
    const res = await server.request('GET', '/health');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  // GET /todos returns the seeded todos in their stored order
  test('GET /todos returns the seeded todos in stored order', async () => {
    const res = await server.request('GET', '/todos');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, readSeed());
  });

  // every todo in the list has id, title, done, repeat and createdAt with the right types
  test('GET /todos items have the documented shape', async () => {
    const res = await server.request('GET', '/todos');
    for (const todo of res.body) {
      assert.deepEqual(Object.keys(todo).sort(), ['createdAt', 'done', 'id', 'repeat', 'title']);
      assert.equal(typeof todo.id, 'string');
      assert.equal(typeof todo.title, 'string');
      assert.equal(typeof todo.done, 'boolean');
      assert.equal(typeof todo.repeat, 'string');
      assert.ok(!Number.isNaN(Date.parse(todo.createdAt)));
    }
  });

  // GET /todos/:id returns the single matching todo
  test('GET /todos/:id returns one todo', async () => {
    const res = await server.request('GET', '/todos/t-43');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, readSeed()[2]);
  });

  // GET /todos/:id answers 404 {"error":"todo not found"} for an unknown id
  test('GET /todos/:id returns 404 for an unknown id', async () => {
    const res = await server.request('GET', '/todos/t-999');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'todo not found' });
  });

  // GET /todos/:id matches ids exactly, so a different letter case is not found
  test('GET /todos/:id is case sensitive', async () => {
    const res = await server.request('GET', '/todos/T-41');
    assert.equal(res.status, 404);
  });

  // GET /stats counts the seeded todos: 6 total, 2 done, 4 open
  test('GET /stats returns totals for the seed data', async () => {
    const res = await server.request('GET', '/stats');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { total: 6, done: 2, open: 4 });
  });

  // a path that no route handles answers 404
  test('an unknown route answers 404', async () => {
    const res = await server.request('GET', '/nope');
    assert.equal(res.status, 404);
  });

  // methods that a route does not offer (for example PUT /todos/:id, POST /stats) are not handled
  test('unsupported methods answer 404', async () => {
    assert.equal((await server.request('PUT', '/todos/t-41', { title: 'x' })).status, 404);
    assert.equal((await server.request('POST', '/stats', {})).status, 404);
    assert.equal((await server.request('DELETE', '/todos')).status, 404);
  });
});

describe('POST /todos', () => {
  // POST /todos creates a todo: 201 with the new todo (generated id, done false, repeat once, timestamp)
  test('creates a todo and returns it with status 201', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/todos', { title: 'Learn node:test' });
      assert.equal(res.status, 201);
      assert.equal(res.body.id, 't-100');
      assert.equal(res.body.title, 'Learn node:test');
      assert.equal(res.body.done, false);
      assert.equal(res.body.repeat, 'once');
      assert.equal(new Date(res.body.createdAt).toISOString(), res.body.createdAt);
    });
  });

  // a todo created with POST can be fetched afterwards and shows up at the end of the list
  test('the created todo is stored', async () => {
    await withServer(async (s) => {
      const created = (await s.request('POST', '/todos', { title: 'Stored' })).body;
      assert.deepEqual((await s.request('GET', `/todos/${created.id}`)).body, created);
      const list = (await s.request('GET', '/todos')).body;
      assert.equal(list.length, 7);
      assert.deepEqual(list[6], created);
    });
  });

  // POST /todos hands out sequential ids
  test('assigns sequential ids', async () => {
    await withServer(async (s) => {
      const a = await s.request('POST', '/todos', { title: 'a' });
      const b = await s.request('POST', '/todos', { title: 'b' });
      assert.equal(a.body.id, 't-100');
      assert.equal(b.body.id, 't-101');
    });
  });

  // POST /todos trims the title
  test('trims the title', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/todos', { title: '   spaced out  ' });
      assert.equal(res.status, 201);
      assert.equal(res.body.title, 'spaced out');
    });
  });

  // POST /todos ignores done, repeat and id sent by the client
  test('ignores done, repeat and id from the client', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/todos', { title: 'x', done: true, repeat: 'daily', id: 'mine' });
      assert.equal(res.status, 201);
      assert.equal(res.body.done, false);
      assert.equal(res.body.repeat, 'once');
      assert.equal(res.body.id, 't-100');
    });
  });

  // POST /todos answers 400 "title is required" when the title is missing, empty, blank or not a string
  test('rejects a missing, blank or non-string title with 400', async () => {
    await withServer(async (s) => {
      const bodies = [{}, { title: '' }, { title: '   ' }, { title: 42 }, { title: null }, { title: ['a'] }, { title: { a: 1 } }, []];
      for (const body of bodies) {
        const res = await s.request('POST', '/todos', body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.deepEqual(res.body, { error: 'title is required' }, JSON.stringify(body));
      }
    });
  });

  // POST /todos with no body at all answers 400 "title is required"
  test('rejects a request without a body with 400', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/todos');
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'title is required' });
    });
  });

  // a rejected POST /todos does not create anything
  test('a rejected request does not change the todo list', async () => {
    await withServer(async (s) => {
      await s.request('POST', '/todos', { title: '' });
      assert.equal((await s.request('GET', '/todos')).body.length, 6);
    });
  });

  // POST /todos with malformed JSON answers a 400 JSON error, not a server error
  test('malformed JSON gives a 400 error response', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/todos', undefined, { raw: '{"title": ' });
      assert.equal(res.status, 400);
      assert.equal(typeof res.body.error, 'string');
      assert.notEqual(res.body.error, 'internal error');
    });
  });
});

describe('PATCH /todos/:id', () => {
  // PATCH changes the title (trimmed) and returns the updated todo
  test('updates the title', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-41', { title: '  Buy oat milk ' });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ...readSeed()[0], title: 'Buy oat milk' });
      assert.equal((await s.request('GET', '/todos/t-41')).body.title, 'Buy oat milk');
    });
  });

  // PATCH can mark a todo done and open again, and /stats follows
  test('updates the done flag and /stats follows', async () => {
    await withServer(async (s) => {
      const done = await s.request('PATCH', '/todos/t-41', { done: true });
      assert.equal(done.status, 200);
      assert.equal(done.body.done, true);
      assert.deepEqual((await s.request('GET', '/stats')).body, { total: 6, done: 3, open: 3 });
      const open = await s.request('PATCH', '/todos/t-42', { done: false });
      assert.equal(open.body.done, false);
      assert.deepEqual((await s.request('GET', '/stats')).body, { total: 6, done: 2, open: 4 });
    });
  });

  // PATCH can change title and done together
  test('updates title and done in one request', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-45', { title: 'Passport renewed', done: true });
      assert.equal(res.body.title, 'Passport renewed');
      assert.equal(res.body.done, true);
    });
  });

  // PATCH answers 404 {"error":"todo not found"} for an unknown id
  test('returns 404 for an unknown id', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-999', { done: true });
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: 'todo not found' });
    });
  });

  // PATCH with an empty object leaves the todo unchanged and still answers 200
  test('an empty update returns the todo unchanged', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-46', {});
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, readSeed()[5]);
    });
  });

  // PATCH with no body at all leaves the todo unchanged
  test('a request without a body returns the todo unchanged', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-46');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, readSeed()[5]);
    });
  });

  // PATCH cannot change id, repeat or createdAt
  test('cannot change id, repeat or createdAt', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-41', { id: 'zzz', repeat: 'daily', createdAt: '2000-01-01T00:00:00.000Z' });
      assert.deepEqual(res.body, readSeed()[0]);
    });
  });

  // PATCH with malformed JSON answers a 400 JSON error
  test('malformed JSON gives a 400 error response', async () => {
    await withServer(async (s) => {
      const res = await s.request('PATCH', '/todos/t-41', undefined, { raw: '{oops' });
      assert.equal(res.status, 400);
      assert.equal(typeof res.body.error, 'string');
    });
  });
});

describe('DELETE /todos/:id', () => {
  // DELETE removes the todo and answers 204 with no body
  test('removes a todo and answers 204 with an empty body', async () => {
    await withServer(async (s) => {
      const res = await s.request('DELETE', '/todos/t-44');
      assert.equal(res.status, 204);
      assert.equal(res.text, '');
    });
  });

  // after DELETE the todo is gone from GET /todos/:id, the list and the stats
  test('a deleted todo disappears everywhere', async () => {
    await withServer(async (s) => {
      await s.request('DELETE', '/todos/t-44');
      assert.equal((await s.request('GET', '/todos/t-44')).status, 404);
      const ids = (await s.request('GET', '/todos')).body.map((t) => t.id);
      assert.deepEqual(ids, ['t-41', 't-42', 't-43', 't-45', 't-46']);
      assert.deepEqual((await s.request('GET', '/stats')).body, { total: 5, done: 1, open: 4 });
    });
  });

  // DELETE answers 404 {"error":"todo not found"} for an unknown id and for an id already deleted
  test('returns 404 for an unknown or already deleted id', async () => {
    await withServer(async (s) => {
      const missing = await s.request('DELETE', '/todos/t-999');
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.body, { error: 'todo not found' });
      assert.equal((await s.request('DELETE', '/todos/t-41')).status, 204);
      assert.equal((await s.request('DELETE', '/todos/t-41')).status, 404);
    });
  });
});

describe('server behaviour', () => {
  // the server does not keep data between runs: a new server starts again from the seed data
  test('each new server starts from the seed data', async () => {
    await withServer(async (s) => {
      await s.request('DELETE', '/todos/t-41');
      await s.request('POST', '/todos', { title: 'temp' });
    });
    await withServer(async (s) => {
      assert.deepEqual((await s.request('GET', '/todos')).body, readSeed());
    });
  });

  // the server prints a "listening" line at startup and one log line per finished request
  test('logs the startup line and one line per request', async () => {
    await withServer(async (s) => {
      assert.match(s.output(), new RegExp(`todo-api listening on http://127\\.0\\.0\\.1:${s.port}`));
      await s.request('GET', '/todos/t-999');
      const deadline = Date.now() + 2000;
      while (!/GET \/todos\/t-999 404 \d+ms/.test(s.output()) && Date.now() < deadline) await sleep(25);
      assert.match(s.output(), /GET \/todos\/t-999 404 \d+ms/);
    });
  });
});
