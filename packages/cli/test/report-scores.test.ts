import { describe, expect, it } from 'vitest';
import { renderScoreSummary } from '../src/report-scores.js';

describe('exported review score summary', () => {
  it('does not invent a score or range for a crash-only log', () => {
    expect(renderScoreSummary([0, 0])).toEqual([
      '| Average score | Not scored |',
      '| Score range | Not scored |',
    ]);
  });

  it('excludes zero and invalid numbers from the summary', () => {
    expect(renderScoreSummary([0, 9, NaN, 6, Infinity, -1, 11])).toEqual([
      '| Average score | 7.5/10 |',
      '| Score range | 6.0 — 9.0 |',
    ]);
  });
});
