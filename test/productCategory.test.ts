import { describe, expect, it } from 'vitest';

import { canonicalProductCategory } from '../src/lib/productCategory';

describe('canonicalProductCategory', () => {
  it('keeps the canonical key', () => {
    expect(canonicalProductCategory('fertilizer')).toBe('fertilizer');
    expect(canonicalProductCategory('Equipment')).toBe('equipment');
  });

  it('folds the display names the seed script wrote', () => {
    // These rows are still in the database; the app showed them as English
    // chips and the category filter missed them.
    expect(canonicalProductCategory('Seeds')).toBe('seed');
    expect(canonicalProductCategory('Tools')).toBe('equipment');
    expect(canonicalProductCategory('Fungicide')).toBe('fungicide');
    expect(canonicalProductCategory('  Pesticide ')).toBe('pesticide');
  });

  it('keeps an unknown category instead of dropping it', () => {
    expect(canonicalProductCategory('Crop')).toBe('crop');
  });
});
