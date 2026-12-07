import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSeed, freshStore } from './helpers.js';

// all() returns every seeded note, in the order they are stored in data/notes.json
test('all returns the seeded notes in stored order', async () => {
  const store = await freshStore();
  assert.deepEqual(store.all(), readSeed());
});

// all() returns deep copies, so changing a result (even nested fields) does not change the store
test('all returns copies that cannot alter the store', async () => {
  const store = await freshStore();
  const notes = store.all();
  notes[0].title = 'hacked';
  notes[0].tags.push('extra');
  notes[0].meta.pinned = false;
  notes.pop();
  const again = store.all();
  assert.equal(again.length, readSeed().length);
  assert.deepEqual(again[0], readSeed()[0]);
});

// get() finds a note by its slug
test('get returns the note with that slug', async () => {
  const store = await freshStore();
  assert.deepEqual(store.get('grocery-list'), readSeed()[1]);
});

// get() returns undefined for an unknown slug
test('get returns undefined for an unknown slug', async () => {
  const store = await freshStore();
  assert.equal(store.get('nope'), undefined);
  assert.equal(store.get(''), undefined);
});

// get() returns a deep copy
test('get returns a copy', async () => {
  const store = await freshStore();
  const note = store.get('welcome-to-notes');
  note.meta.author = 'someone else';
  note.tags.length = 0;
  assert.deepEqual(store.get('welcome-to-notes'), readSeed()[0]);
});

// has() says whether a slug exists
test('has tells whether a slug exists', async () => {
  const store = await freshStore();
  assert.equal(store.has('grocery-list'), true);
  assert.equal(store.has('nope'), false);
});

// add() stores a new note, returns it, and makes it visible to get(), has() and all()
test('add stores a note and returns it', async () => {
  const store = await freshStore();
  const note = {
    slug: 'new-one',
    title: 'New one',
    body: 'text',
    tags: ['a'],
    meta: { author: 'me', pinned: false },
    createdAt: '2026-12-01T00:00:00.000Z',
  };
  assert.deepEqual(store.add(note), note);
  assert.equal(store.has('new-one'), true);
  assert.deepEqual(store.get('new-one'), note);
  const all = store.all();
  assert.equal(all.length, readSeed().length + 1);
  assert.equal(all[all.length - 1].slug, 'new-one');
});

// add() keeps its own copy, so changing the object afterwards (or the returned one) does not change the stored note
test('add stores a copy of what it was given', async () => {
  const store = await freshStore();
  const note = { slug: 'copy-me', title: 'Copy me', body: '', tags: ['x'], meta: { author: 'me', pinned: false }, createdAt: '2026-12-01T00:00:00.000Z' };
  const returned = store.add(note);
  note.tags.push('y');
  returned.title = 'changed';
  assert.deepEqual(store.get('copy-me').tags, ['x']);
  assert.equal(store.get('copy-me').title, 'Copy me');
});

// the store starts from the seed data each time it is loaded, because nothing is persisted
test('added notes are not persisted between loads', async () => {
  const first = await freshStore();
  first.add({ slug: 'temp', title: 'Temp', body: '', tags: [], meta: {}, createdAt: '2026-12-01T00:00:00.000Z' });
  const second = await freshStore();
  assert.equal(second.has('temp'), false);
});
