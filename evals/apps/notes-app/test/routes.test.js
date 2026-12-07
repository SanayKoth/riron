import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readSeed, withServer, startServer, sleep } from './helpers.js';

const SEED_SLUGS_NEWEST_FIRST = [
  'quarterly-goals',
  'meeting-notes-2026-11-24',
  'reading-queue',
  'ideas-for-the-garden',
  'grocery-list',
  'welcome-to-notes',
];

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

  // GET /notes lists all notes, newest first by createdAt
  test('GET /notes lists the notes newest first', async () => {
    const res = await server.request('GET', '/notes');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map((n) => n.slug), SEED_SLUGS_NEWEST_FIRST);
    const dates = res.body.map((n) => n.createdAt);
    assert.deepEqual(dates, [...dates].sort().reverse());
  });

  // GET /notes items only contain slug, title, tags and createdAt (no body or meta)
  test('GET /notes items are summaries without body or meta', async () => {
    const res = await server.request('GET', '/notes');
    const seed = new Map(readSeed().map((n) => [n.slug, n]));
    for (const item of res.body) {
      assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'slug', 'tags', 'title']);
      const note = seed.get(item.slug);
      assert.equal(item.title, note.title);
      assert.deepEqual(item.tags, note.tags);
      assert.equal(item.createdAt, note.createdAt);
    }
  });

  // GET /notes/:slug returns the complete note, including body and meta
  test('GET /notes/:slug returns the full note', async () => {
    const res = await server.request('GET', '/notes/grocery-list');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, readSeed()[1]);
  });

  // GET /notes/:slug answers 404 {"error":"note not found"} for an unknown slug
  test('GET /notes/:slug returns 404 for an unknown slug', async () => {
    const res = await server.request('GET', '/notes/does-not-exist');
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'note not found' });
  });

  // GET /notes/:slug matches the slug exactly (no case folding)
  test('GET /notes/:slug is case sensitive', async () => {
    const res = await server.request('GET', '/notes/Grocery-List');
    assert.equal(res.status, 404);
  });

  // GET /search finds notes whose title contains the text, ignoring case, and returns only slug and title
  test('GET /search matches titles case-insensitively', async () => {
    const res = await server.request('GET', '/search?q=GROCERY');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [{ slug: 'grocery-list', title: 'Grocery list' }]);
  });

  // GET /search also looks in the body of notes
  test('GET /search matches note bodies', async () => {
    const res = await server.request('GET', '/search?q=tomatoes');
    assert.deepEqual(res.body, [{ slug: 'ideas-for-the-garden', title: 'Ideas for the garden' }]);
  });

  // GET /search also looks in the tags of notes
  test('GET /search matches tags', async () => {
    const res = await server.request('GET', '/search?q=planning');
    assert.deepEqual(res.body, [{ slug: 'quarterly-goals', title: 'Quarterly goals' }]);
  });

  // GET /search returns every matching note, in stored order
  test('GET /search returns all matches in stored order', async () => {
    const res = await server.request('GET', '/search?q=home');
    assert.deepEqual(res.body.map((n) => n.slug), ['grocery-list', 'ideas-for-the-garden']);
  });

  // GET /search can match text with spaces (URL-encoded)
  test('GET /search handles multi-word queries', async () => {
    const res = await server.request('GET', '/search?q=oat%20milk');
    assert.deepEqual(res.body.map((n) => n.slug), ['grocery-list']);
  });

  // GET /search answers an empty list when nothing matches
  test('GET /search with no match returns an empty list', async () => {
    const res = await server.request('GET', '/search?q=zzzzzz');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });

  // GET /search answers an empty list (not every note) when q is empty or missing
  test('GET /search with an empty or missing q returns an empty list', async () => {
    assert.deepEqual((await server.request('GET', '/search?q=')).body, []);
    assert.deepEqual((await server.request('GET', '/search')).body, []);
  });

  // GET /tags counts how many notes use each tag, sorted by tag name, with untagged notes counted as "(untagged)"
  test('GET /tags counts notes per tag, sorted by name', async () => {
    const res = await server.request('GET', '/tags');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [
      { tag: '(untagged)', count: 1 },
      { tag: 'garden', count: 1 },
      { tag: 'home', count: 2 },
      { tag: 'intro', count: 1 },
      { tag: 'meta', count: 1 },
      { tag: 'planning', count: 1 },
      { tag: 'shopping', count: 1 },
      { tag: 'work', count: 2 },
    ]);
  });

  // a path that no route handles answers 404
  test('an unknown route answers 404', async () => {
    const res = await server.request('GET', '/nope');
    assert.equal(res.status, 404);
  });

  // routes only answer the methods they define (no PUT or DELETE on notes)
  test('unsupported methods answer 404', async () => {
    assert.equal((await server.request('DELETE', '/notes/grocery-list')).status, 404);
    assert.equal((await server.request('PUT', '/notes/grocery-list', { title: 'x' })).status, 404);
    assert.equal((await server.request('POST', '/tags', {})).status, 404);
  });
});

describe('POST /notes', () => {
  // POST /notes with just a title creates a note: 201, slug made from the title, empty body and tags, anonymous unpinned meta
  test('creates a note from a title with defaults', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: 'Hello, World!' });
      assert.equal(res.status, 201);
      assert.deepEqual(Object.keys(res.body).sort(), ['body', 'createdAt', 'meta', 'slug', 'tags', 'title']);
      assert.equal(res.body.slug, 'hello-world');
      assert.equal(res.body.title, 'Hello, World!');
      assert.equal(res.body.body, '');
      assert.deepEqual(res.body.tags, []);
      assert.deepEqual(res.body.meta, { author: 'anonymous', pinned: false });
      assert.equal(new Date(res.body.createdAt).toISOString(), res.body.createdAt);
    });
  });

  // POST /notes keeps the given body and tags
  test('stores the body and tags that were sent', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: 'With extras', body: 'Some text', tags: ['a', 'b'] });
      assert.equal(res.status, 201);
      assert.equal(res.body.body, 'Some text');
      assert.deepEqual(res.body.tags, ['a', 'b']);
    });
  });

  // POST /notes trims the title
  test('trims the title', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: '   Padded title   ' });
      assert.equal(res.body.title, 'Padded title');
      assert.equal(res.body.slug, 'padded-title');
    });
  });

  // POST /notes uses the given slug (cleaned up the same way as a title) instead of the title
  test('uses a custom slug, cleaned into slug form', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: 'Anything', slug: 'My Custom Slug!' });
      assert.equal(res.status, 201);
      assert.equal(res.body.slug, 'my-custom-slug');
      assert.equal((await s.request('GET', '/notes/my-custom-slug')).status, 200);
    });
  });

  // POST /notes turns tags into strings and treats a tags value that is not a list as no tags
  test('coerces tags to strings and ignores non-list tags', async () => {
    await withServer(async (s) => {
      const a = await s.request('POST', '/notes', { title: 'Tag numbers', tags: [1, true, 'x'] });
      assert.deepEqual(a.body.tags, ['1', 'true', 'x']);
      const b = await s.request('POST', '/notes', { title: 'Tag string', tags: 'work' });
      assert.deepEqual(b.body.tags, []);
    });
  });

  // POST /notes turns a non-string body (for example a number) into text
  test('coerces the body to text', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: 'Number body', body: 123 });
      assert.equal(res.body.body, '123');
    });
  });

  // a created note shows up in GET /notes/:slug, at the top of GET /notes (newest first), in /search and in /tags
  test('the created note appears in the other routes', async () => {
    await withServer(async (s) => {
      const created = (await s.request('POST', '/notes', { title: 'Fresh idea', body: 'zebra stripes', tags: ['zoo'] })).body;
      assert.deepEqual((await s.request('GET', '/notes/fresh-idea')).body, created);
      const list = (await s.request('GET', '/notes')).body;
      assert.equal(list.length, 7);
      assert.equal(list[0].slug, 'fresh-idea');
      assert.deepEqual((await s.request('GET', '/search?q=zebra')).body, [{ slug: 'fresh-idea', title: 'Fresh idea' }]);
      const tags = (await s.request('GET', '/tags')).body;
      assert.deepEqual(tags.find((t) => t.tag === 'zoo'), { tag: 'zoo', count: 1 });
    });
  });

  // POST /notes with a note without tags counts it under "(untagged)" in /tags
  test('a created note without tags is counted as untagged', async () => {
    await withServer(async (s) => {
      await s.request('POST', '/notes', { title: 'No tags here' });
      const tags = (await s.request('GET', '/tags')).body;
      assert.deepEqual(tags.find((t) => t.tag === '(untagged)'), { tag: '(untagged)', count: 2 });
    });
  });

  // POST /notes answers 409 when a note with the same slug already exists
  test('answers 409 for a duplicate slug', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: 'Grocery list' });
      assert.equal(res.status, 409);
      assert.deepEqual(res.body, { error: 'a note called "grocery-list" already exists' });
    });
  });

  // POST /notes answers 409 when the custom slug is already taken, and does not overwrite the existing note
  test('a duplicate custom slug is rejected and the original is kept', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', { title: 'Different title', slug: 'grocery-list' });
      assert.equal(res.status, 409);
      assert.equal((await s.request('GET', '/notes/grocery-list')).body.title, 'Grocery list');
    });
  });

  // creating the same note twice: the first answers 201, the second 409
  test('the second identical POST gets 409', async () => {
    await withServer(async (s) => {
      assert.equal((await s.request('POST', '/notes', { title: 'Once only' })).status, 201);
      assert.equal((await s.request('POST', '/notes', { title: 'Once only' })).status, 409);
    });
  });

  // POST /notes answers 400 "title is required" when the title is missing, blank or not a string
  test('rejects a missing, blank or non-string title with 400', async () => {
    await withServer(async (s) => {
      const bodies = [{}, { title: '' }, { title: '   ' }, { title: 5 }, { title: null }, { title: ['x'] }, { body: 'only body' }];
      for (const body of bodies) {
        const res = await s.request('POST', '/notes', body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.deepEqual(res.body, { error: 'title is required' }, JSON.stringify(body));
      }
    });
  });

  // POST /notes without any body answers 400 "title is required"
  test('rejects a request without a body with 400', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes');
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'title is required' });
    });
  });

  // POST /notes answers 400 when no slug can be made from the title or the given slug
  test('rejects a title or slug that gives an empty slug with 400', async () => {
    await withServer(async (s) => {
      const a = await s.request('POST', '/notes', { title: '!!! ???' });
      assert.equal(a.status, 400);
      assert.deepEqual(a.body, { error: 'could not make a slug from that title' });
      const b = await s.request('POST', '/notes', { title: 'Valid title', slug: '***' });
      assert.equal(b.status, 400);
      assert.deepEqual(b.body, { error: 'could not make a slug from that title' });
    });
  });

  // a rejected POST /notes does not add anything
  test('rejected requests do not change the notes', async () => {
    await withServer(async (s) => {
      await s.request('POST', '/notes', { title: '' });
      await s.request('POST', '/notes', { title: 'Grocery list' });
      assert.equal((await s.request('GET', '/notes')).body.length, 6);
    });
  });

  // POST /notes with malformed JSON answers 400
  test('malformed JSON gives a 400 error response', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', undefined, { raw: '{"title": ' });
      assert.equal(res.status, 400);
    });
  });

  // POST /notes with a JSON content type but an empty body answers 400
  test('an empty body with a JSON content type gives 400', async () => {
    await withServer(async (s) => {
      const res = await s.request('POST', '/notes', undefined, { raw: '' });
      assert.equal(res.status, 400);
    });
  });
});

describe('server behaviour', () => {
  // the server starts again from the seed data each time, because nothing is persisted
  test('a new server starts from the seed data', async () => {
    await withServer(async (s) => {
      await s.request('POST', '/notes', { title: 'Temporary' });
    });
    await withServer(async (s) => {
      assert.equal((await s.request('GET', '/notes/temporary')).status, 404);
      assert.equal((await s.request('GET', '/notes')).body.length, 6);
    });
  });

  // the server prints a "listening" line at startup
  test('prints a listening line at startup', async () => {
    await withServer(async (s) => {
      const deadline = Date.now() + 2000;
      while (!s.output().includes('listening') && Date.now() < deadline) await sleep(25);
      assert.match(s.output(), new RegExp(`notes-app listening on http://127\\.0\\.0\\.1:${s.port}`));
    });
  });
});
