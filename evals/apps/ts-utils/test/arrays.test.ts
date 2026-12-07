import { describe, expect, it } from 'vitest';
import { chunk, groupBy, sum, unique } from '../src/arrays.ts';

describe('chunk', () => {
  it('splits into groups and keeps a shorter last group', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('returns no groups for no items', () => {
    expect(chunk([], 3)).toEqual([]);
  });

  it('rejects a size that is not a positive whole number', () => {
    expect(() => chunk([1], 0)).toThrow(RangeError);
  });
});

describe('unique', () => {
  it('keeps the first occurrence of each item', () => {
    expect(unique(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c']);
  });

  it('keeps numbers as numbers', () => {
    expect(unique([1, 2, 2])).toEqual([1, 2]);
  });
});

describe('groupBy', () => {
  it('groups items by the key the function returns', () => {
    expect(groupBy(['apple', 'avocado', 'banana'], (word) => word.charAt(0))).toEqual({
      a: ['apple', 'avocado'],
      b: ['banana'],
    });
  });
});

describe('sum', () => {
  it('adds the numbers up', () => {
    expect(sum([1, 2, 3.5])).toBe(6.5);
  });
});
