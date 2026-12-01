#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import * as store from '../lib/store.js';
import { excerpt, slugify } from '../lib/text.js';

const HELP = `notes: read the notes in the data folder

Usage:
  notes --help           show this help
  notes --version        show the version
  notes list             list every note
  notes show <slug>      show one note
`;

function readVersion() {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  return pkg.version;
}

function list() {
  for (const note of store.all()) {
    const primary = note.tags[0]?.toUpperCase() ?? '-';
    console.log(`[${primary}] ${note.slug}  ${note.title}`);
  }
}

function show(rawSlug) {
  if (rawSlug === undefined) throw new Error('show needs a slug');
  const note = store.get(slugify(rawSlug));
  if (note === undefined) throw new Error(`no note called "${rawSlug}"`);
  console.log(note.title);
  console.log(`tags: ${note.tags.length > 0 ? note.tags.join(', ') : '(none)'}`);
  console.log('');
  console.log(excerpt(note.body, 200));
}

function main(args) {
  const [command, ...rest] = args;
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    case '--version':
    case '-v':
      console.log(readVersion());
      return;
    case 'list':
      list();
      return;
    case 'show':
      show(rest[0]);
      return;
    default:
      throw new Error(`unknown command "${command}"; try --help`);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`notes: ${error.message}`);
  process.exitCode = 1;
}
