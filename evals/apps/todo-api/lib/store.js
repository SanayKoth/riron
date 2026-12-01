'use strict';

const seed = require('../data/seed.json');

// In-memory store, loaded from data/seed.json. Nothing is persisted.
let todos = seed.map((todo) => ({ ...todo }));
let nextNumber = 100;

function list() {
  return todos.map((todo) => ({ ...todo }));
}

function get(id) {
  const todo = todos.find((item) => item.id === id);
  return todo ? { ...todo } : undefined;
}

function create({ title }) {
  const todo = {
    id: `t-${nextNumber++}`,
    title: typeof title === 'string' ? title.trim() : '',
    done: false,
    repeat: 'once',
    createdAt: new Date().toISOString(),
  };
  todos.push(todo);
  return { ...todo };
}

function update(id, changes) {
  const todo = todos.find((item) => item.id === id);
  if (!todo) return undefined;
  if (typeof changes.title === 'string' && changes.title.trim() !== '') todo.title = changes.title.trim();
  if (typeof changes.done === 'boolean') todo.done = changes.done;
  return { ...todo };
}

function remove(id) {
  const index = todos.findIndex((item) => item.id === id);
  if (index === -1) return false;
  todos.splice(index, 1);
  return true;
}

function stats() {
  let done = 0;
  for (let i = 0; i < todos.length; i++) {
    if (todos[i].done) done += 1;
  }
  return { total: todos.length, done, open: todos.length - done };
}

module.exports = { list, get, create, update, remove, stats };
