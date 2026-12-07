import { describe, expect, it } from 'vitest';
import { parseCsvLine } from '../src/legacy.ts';

describe('parseCsvLine', () => {
  it('splits a plain line and trims the fields', () => {
    expect(parseCsvLine('a, b ,c')).toEqual(['a', 'b', 'c']);
  });

  // Known issue: a comma inside quotes still splits the field. Not fixed yet.
  it('keeps a quoted comma inside its field', () => {
    expect(parseCsvLine('a,"b,c",d')).toEqual(['a', 'b,c', 'd']);
  });
});
