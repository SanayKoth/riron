import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify, excerpt } from '../lib/text.js';

// slugify lowercases the text and joins words with single dashes, dropping punctuation
test('slugify turns a title into a lowercase dash-separated slug', () => {
  assert.equal(slugify('Meeting Notes, 24 November!'), 'meeting-notes-24-november');
});

// slugify keeps digits
test('slugify keeps numbers', () => {
  assert.equal(slugify('Top 10 of 2026'), 'top-10-of-2026');
});

// slugify collapses runs of spaces and symbols into one dash and removes dashes at both ends
test('slugify collapses separators and trims dashes at the ends', () => {
  assert.equal(slugify('  --Hello__World--  '), 'hello-world');
  assert.equal(slugify('a   b\t\tc'), 'a-b-c');
});

// slugify leaves an already clean slug as it is
test('slugify is idempotent on a clean slug', () => {
  assert.equal(slugify('grocery-list'), 'grocery-list');
  assert.equal(slugify(slugify('Some Title Here')), 'some-title-here');
});

// slugify gives an empty string when nothing usable is left
test('slugify returns an empty string when there are no usable characters', () => {
  assert.equal(slugify(''), '');
  assert.equal(slugify('!!! ???'), '');
  assert.equal(slugify('日本語'), '');
});

// slugify accepts non-string input by converting it to text
test('slugify converts non-strings to text first', () => {
  assert.equal(slugify(42), '42');
});

// slugify folds compatibility characters (like ligatures and circled digits) to plain ones
test('slugify normalises compatibility characters', () => {
  assert.equal(slugify('ﬁne ①'), 'fine-1');
});

// excerpt returns short text unchanged
test('excerpt returns text that fits unchanged', () => {
  assert.equal(excerpt('hello world'), 'hello world');
  assert.equal(excerpt('hello world', 11), 'hello world');
});

// excerpt collapses all runs of whitespace (including newlines) and trims the ends
test('excerpt collapses whitespace and trims', () => {
  assert.equal(excerpt('  a   b\n c  '), 'a b c');
});

// excerpt cuts long text at a word boundary and adds "..."
test('excerpt cuts long text at a word boundary and appends "..."', () => {
  const text = 'The quick brown fox jumps over the lazy dog and keeps running far away from here';
  assert.equal(excerpt(text), 'The quick brown fox jumps over the lazy dog and keeps...');
  assert.equal(excerpt(text, 20), 'The quick brown fox...');
});

// excerpt never cuts in the middle of a word when a space is available
test('excerpt does not split a word', () => {
  assert.equal(excerpt('hello world', 8), 'hello...');
});

// excerpt cuts the text hard at the limit when the first word is longer than the limit
test('excerpt hard-cuts a single long word', () => {
  assert.equal(excerpt('abcdefghijklmnop', 5), 'abcde...');
});

// excerpt returns an empty string for empty input
test('excerpt of empty text is empty', () => {
  assert.equal(excerpt(''), '');
});

// excerpt uses 60 characters as its default limit
test('excerpt defaults to a limit of 60 characters', () => {
  const sixty = 'a'.repeat(60);
  assert.equal(excerpt(sixty), sixty);
  assert.equal(excerpt(`${sixty} more`), `${sixty}...`);
  const words = Array.from({ length: 30 }, () => 'word').join(' ');
  const result = excerpt(words);
  assert.ok(result.endsWith('...'));
  assert.ok(result.length <= 63);
});
