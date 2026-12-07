import { describe, expect, it } from 'vitest';
import { describe as summarize, mean, median, percentile } from '../src/stats.ts';

describe('mean', () => {
  it('averages the values', () => {
    expect(mean([1, 2, 3, 6])).toBe(3);
  });

  it('is zero for no values', () => {
    expect(mean([])).toBe(0);
  });
});

describe('median', () => {
  it('picks the middle value of an odd-length list', () => {
    expect(median([5, 1, 3])).toBe(3);
  });

  it('averages the two middle values of an even-length list', () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('percentile', () => {
  it('uses the nearest rank', () => {
    expect(percentile([15, 20, 35, 40, 50], 30)).toBe(20);
  });
});

describe('describe', () => {
  it('summarizes a list of numbers', () => {
    expect(summarize([2, 4, 4, 6])).toEqual({ count: 4, mean: 4, median: 4, min: 2, max: 6 });
  });
});
