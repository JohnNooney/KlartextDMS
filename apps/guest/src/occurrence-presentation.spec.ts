import { describe, expect, it } from 'vitest';
import { collapsedOccurrencesLabel } from './occurrence-presentation';

describe('occurrence presentation', () => {
  it('pluralizes the collapsed Occurrence count', () => {
    expect(collapsedOccurrencesLabel(1)).toBe('1 more Occurrence · Show all');
    expect(collapsedOccurrencesLabel(2)).toBe('2 more Occurrences · Show all');
  });
});
