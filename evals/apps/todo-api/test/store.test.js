'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readSeed, freshModule } = require('./helpers');

const freshStore = () => freshModule('store.js');

// list() returns the seeded todos in the order they are stored in data/seed.json
test('list returns the seeded todos in stored order', () => {
  const store = freshStore();
  assert.deepEqual(store.list(), readSeed());
});

// list() hands out copies, so changing a returned todo or the returned array does not change the store
test('list returns copies that cannot alter the store', () => {
  const store = freshStore();
  const first = store.list();
  first[0].title = 'hacked';
  first.pop();
  const second = store.list();
  assert.equal(second.length, readSeed().length);
  assert.equal(second[0].title, 'Buy milk');
});

// get() finds a todo by its id
test('get returns the todo with the given id', () => {
  const store = freshStore();
  assert.deepEqual(store.get('t-42'), readSeed()[1]);
});

// get() returns undefined when no todo has that id
test('get returns undefined for an unknown id', () => {
  const store = freshStore();
  assert.equal(store.get('t-999'), undefined);
  assert.equal(store.get(''), undefined);
});

// get() ids are matched exactly, as strings (a number is not the same as the string id)
test('get does not match ids loosely', () => {
  const store = freshStore();
  assert.equal(store.get(41), undefined);
  assert.equal(store.get('T-41'), undefined);
});

// get() returns a copy, so editing it does not change the stored todo
test('get returns a copy', () => {
  const store = freshStore();
  const todo = store.get('t-41');
  todo.done = true;
  assert.equal(store.get('t-41').done, false);
});

// create() builds a new open, one-off todo with a generated id and a creation timestamp
test('create returns a new todo with default fields', () => {
  const store = freshStore();
  const before = Date.now();
  const todo = store.create({ title: 'Learn node:test' });
  const after = Date.now();
  assert.deepEqual(Object.keys(todo).sort(), ['createdAt', 'done', 'id', 'repeat', 'title']);
  assert.equal(todo.id, 't-100');
  assert.equal(todo.title, 'Learn node:test');
  assert.equal(todo.done, false);
  assert.equal(todo.repeat, 'once');
  const created = new Date(todo.createdAt);
  assert.equal(created.toISOString(), todo.createdAt);
  assert.ok(created.getTime() >= before && created.getTime() <= after);
});

// create() gives each new todo the next id (t-100, t-101, ...)
test('create numbers ids sequentially from t-100', () => {
  const store = freshStore();
  assert.equal(store.create({ title: 'a' }).id, 't-100');
  assert.equal(store.create({ title: 'b' }).id, 't-101');
  assert.equal(store.create({ title: 'c' }).id, 't-102');
});

// create() trims leading and trailing whitespace from the title
test('create trims the title', () => {
  const store = freshStore();
  assert.equal(store.create({ title: '   padded   ' }).title, 'padded');
});

// create() adds the todo at the end of the list and makes it retrievable by id
test('create appends the todo to the store', () => {
  const store = freshStore();
  const todo = store.create({ title: 'last one' });
  const all = store.list();
  assert.equal(all.length, readSeed().length + 1);
  assert.deepEqual(all[all.length - 1], todo);
  assert.deepEqual(store.get(todo.id), todo);
});

// create() returns a copy, so editing the result does not change the stored todo
test('create returns a copy', () => {
  const store = freshStore();
  const todo = store.create({ title: 'original' });
  todo.title = 'changed';
  assert.equal(store.get(todo.id).title, 'original');
});

// update() changes the title (trimmed) and returns the updated todo
test('update changes and trims the title', () => {
  const store = freshStore();
  const updated = store.update('t-41', { title: '  Buy oat milk  ' });
  assert.equal(updated.title, 'Buy oat milk');
  assert.equal(store.get('t-41').title, 'Buy oat milk');
});

// update() can mark a todo done and open again
test('update changes the done flag', () => {
  const store = freshStore();
  assert.equal(store.update('t-41', { done: true }).done, true);
  assert.equal(store.get('t-41').done, true);
  assert.equal(store.update('t-41', { done: false }).done, false);
});

// update() changes only the fields that were supplied
test('update leaves other fields alone', () => {
  const store = freshStore();
  const before = store.get('t-43');
  const updated = store.update('t-43', { done: true });
  assert.deepEqual(updated, { ...before, done: true });
});

// update() ignores an empty or blank title and a title that is not a string
test('update ignores invalid titles', () => {
  const store = freshStore();
  for (const title of ['', '   ', 5, null, ['x']]) {
    assert.equal(store.update('t-41', { title }).title, 'Buy milk');
  }
});

// update() ignores a done value that is not a real boolean
test('update ignores non-boolean done values', () => {
  const store = freshStore();
  for (const done of ['true', 1, 0, null, 'yes']) {
    assert.equal(store.update('t-41', { done }).done, false);
  }
});

// update() cannot change the id, the repeat setting or the creation time
test('update cannot change id, repeat or createdAt', () => {
  const store = freshStore();
  const before = store.get('t-41');
  const updated = store.update('t-41', { id: 'x-1', repeat: 'daily', createdAt: '2000-01-01T00:00:00.000Z' });
  assert.deepEqual(updated, before);
  assert.equal(store.get('x-1'), undefined);
});

// update() with no changes returns the todo unchanged
test('update with an empty changes object returns the todo as it is', () => {
  const store = freshStore();
  assert.deepEqual(store.update('t-45', {}), readSeed()[4]);
});

// update() returns undefined when the id does not exist
test('update returns undefined for an unknown id', () => {
  const store = freshStore();
  assert.equal(store.update('t-999', { done: true }), undefined);
});

// update() returns a copy, so editing the result does not change the stored todo
test('update returns a copy', () => {
  const store = freshStore();
  const updated = store.update('t-41', { done: true });
  updated.title = 'changed afterwards';
  assert.equal(store.get('t-41').title, 'Buy milk');
});

// remove() deletes an existing todo and reports true
test('remove deletes the todo and returns true', () => {
  const store = freshStore();
  assert.equal(store.remove('t-43'), true);
  assert.equal(store.get('t-43'), undefined);
  assert.deepEqual(store.list().map((t) => t.id), ['t-41', 't-42', 't-44', 't-45', 't-46']);
});

// remove() reports false when there is nothing to delete, including a second delete of the same id
test('remove returns false for an unknown or already removed id', () => {
  const store = freshStore();
  assert.equal(store.remove('t-999'), false);
  assert.equal(store.remove('t-41'), true);
  assert.equal(store.remove('t-41'), false);
  assert.equal(store.list().length, readSeed().length - 1);
});

// ids of removed todos are not handed out again to new todos
test('create does not reuse the id of a removed todo', () => {
  const store = freshStore();
  const first = store.create({ title: 'temp' });
  store.remove(first.id);
  assert.equal(store.create({ title: 'next' }).id, 't-101');
});

// stats() counts the seeded todos: 6 in total, 2 done, 4 open
test('stats counts total, done and open todos for the seed data', () => {
  const store = freshStore();
  assert.deepEqual(store.stats(), { total: 6, done: 2, open: 4 });
});

// stats() follows creates, updates and removes
test('stats reflects changes to the store', () => {
  const store = freshStore();
  store.create({ title: 'new' });
  store.update('t-41', { done: true });
  store.remove('t-42');
  assert.deepEqual(store.stats(), { total: 6, done: 2, open: 4 });
  store.update('t-43', { done: true });
  assert.deepEqual(store.stats(), { total: 6, done: 3, open: 3 });
});

// stats() is all zeros when the store is empty
test('stats of an empty store is all zeros', () => {
  const store = freshStore();
  for (const todo of store.list()) store.remove(todo.id);
  assert.deepEqual(store.stats(), { total: 0, done: 0, open: 0 });
});

// the store starts from the seed again each time it is loaded, because nothing is persisted
test('changes are not persisted between loads of the store', () => {
  const first = freshStore();
  first.remove('t-41');
  const second = freshStore();
  assert.ok(second.get('t-41'));
});
