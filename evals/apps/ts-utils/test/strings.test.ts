import { describe, expect, it } from 'vitest';
import { slugify, titleCase, truncate, wordCount } from '../src/strings.ts';

describe('slugify', () => {
  it('lower-cases and joins words with dashes', () => {
    expect(slugify('Hello World')).toBe('hello-world');
  });

  it('removes accents', () => {
    expect(slugify('Crème Brûlée')).toBe('creme-brulee');
  });

  it('trims dashes at both ends', () => {
    expect(slugify('  --Hello, World!--  ')).toBe('hello-world');
  });
});

describe('titleCase', () => {
  it('capitalizes every word and lower-cases the rest', () => {
    expect(titleCase('hello  WORLD')).toBe('Hello World');
  });
});

describe('truncate', () => {
  it('returns short text unchanged', () => {
    expect(truncate('short', 10)).toBe('short');
  });

  it('cuts long text and ends it with an ellipsis', () => {
    expect(truncate('a long sentence', 8)).toBe('a long …');
  });
});

describe('wordCount', () => {
  it('counts words separated by any whitespace', () => {
    expect(wordCount('one  two\nthree')).toBe(3);
  });

  it('counts an empty text as zero words', () => {
    expect(wordCount('   ')).toBe(0);
  });
});
