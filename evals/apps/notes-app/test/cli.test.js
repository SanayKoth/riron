import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCli, readVersion } from './helpers.js';

const USAGE_LINES = [
  'notes --help           show this help',
  'notes --version        show the version',
  'notes list             list every note',
  'notes show <slug>      show one note',
];

// `notes --help` prints the usage text and exits 0
test('--help prints the usage and exits 0', async () => {
  const { code, stdout, stderr } = await runCli(['--help']);
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.match(stdout, /^notes: read the notes in the data folder\n/);
  assert.match(stdout, /Usage:/);
  for (const line of USAGE_LINES) assert.ok(stdout.includes(line), line);
});

// `notes` with no arguments and `notes -h` print the same help as --help
test('no arguments and -h print the same help as --help', async () => {
  const help = await runCli(['--help']);
  const none = await runCli([]);
  const short = await runCli(['-h']);
  assert.equal(none.code, 0);
  assert.equal(short.code, 0);
  assert.equal(none.stdout, help.stdout);
  assert.equal(short.stdout, help.stdout);
});

// `notes --version` prints the version from package.json and exits 0
test('--version prints the package version', async () => {
  const { code, stdout, stderr } = await runCli(['--version']);
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(stdout, `${readVersion()}\n`);
});

// `notes -v` is a short form of --version
test('-v prints the package version', async () => {
  const { code, stdout } = await runCli(['-v']);
  assert.equal(code, 0);
  assert.equal(stdout, `${readVersion()}\n`);
});

// `notes list` prints one line per note, in stored order, as "[FIRST-TAG-UPPERCASE] slug  title", with "[-]" for untagged notes
test('list prints one line per note with its first tag, slug and title', async () => {
  const { code, stdout, stderr } = await runCli(['list']);
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(stdout, [
    '[INTRO] welcome-to-notes  Welcome to Notes',
    '[HOME] grocery-list  Grocery list',
    '[WORK] meeting-notes-2026-11-24  Meeting notes, 24 November',
    '[HOME] ideas-for-the-garden  Ideas for the garden',
    '[-] reading-queue  Reading queue',
    '[WORK] quarterly-goals  Quarterly goals',
    '',
  ].join('\n'));
});

// `notes show <slug>` prints the title, the tags, a blank line and the body
test('show prints title, tags and body of a note', async () => {
  const { code, stdout, stderr } = await runCli(['show', 'grocery-list']);
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(stdout, 'Grocery list\ntags: home, shopping\n\nOat milk, coffee beans, lemons, rice, olive oil.\n');
});

// `notes show` writes "tags: (none)" for a note without tags
test('show says "(none)" for a note without tags', async () => {
  const { code, stdout } = await runCli(['show', 'reading-queue']);
  assert.equal(code, 0);
  assert.equal(stdout.split('\n')[0], 'Reading queue');
  assert.equal(stdout.split('\n')[1], 'tags: (none)');
});

// `notes show` turns what you type into a slug first, so a title or other casing finds the note
test('show accepts a title or differently written slug', async () => {
  const expected = (await runCli(['show', 'grocery-list'])).stdout;
  for (const arg of ['Grocery list', 'GROCERY-LIST', 'grocery_list']) {
    const res = await runCli(['show', arg]);
    assert.equal(res.code, 0, arg);
    assert.equal(res.stdout, expected, arg);
  }
});

// `notes show` for a note that does not exist prints an error on stderr, nothing on stdout, and exits 1
test('show of an unknown note fails with exit code 1', async () => {
  const { code, stdout, stderr } = await runCli(['show', 'does-not-exist']);
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.equal(stderr, 'notes: no note called "does-not-exist"\n');
});

// `notes show` without a slug explains that a slug is needed and exits 1
test('show without a slug fails with exit code 1', async () => {
  const { code, stdout, stderr } = await runCli(['show']);
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.equal(stderr, 'notes: show needs a slug\n');
});

// `notes show` with a value that has no usable slug characters reports no such note and exits 1
test('show with only punctuation reports no such note', async () => {
  const { code, stderr } = await runCli(['show', '!!!']);
  assert.equal(code, 1);
  assert.equal(stderr, 'notes: no note called "!!!"\n');
});

// an unknown command prints an error pointing at --help on stderr and exits 1
test('an unknown command fails with exit code 1', async () => {
  const { code, stdout, stderr } = await runCli(['frobnicate']);
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.equal(stderr, 'notes: unknown command "frobnicate"; try --help\n');
});
