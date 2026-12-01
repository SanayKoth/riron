import { readFileSync } from 'node:fs';

// In-memory store, loaded from data/notes.json. Nothing is persisted.
const seed = JSON.parse(readFileSync(new URL('../data/notes.json', import.meta.url), 'utf8'));
const notes = new Map(seed.map((note) => [note.slug, structuredClone(note)]));

export function all() {
  return [...notes.values()].map((note) => structuredClone(note));
}

export function get(slug) {
  const note = notes.get(slug);
  return note === undefined ? undefined : structuredClone(note);
}

export function has(slug) {
  return notes.has(slug);
}

export function add(note) {
  notes.set(note.slug, structuredClone(note));
  return structuredClone(note);
}
