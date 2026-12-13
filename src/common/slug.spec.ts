import { slugBase, uniqueSlug, SLUG_PATTERN } from './slug';

describe('slugs', () => {
  it('drops titles and punctuation', () => {
    expect(slugBase('Dr. Farhana Rahman')).toBe('farhana-rahman');
    expect(slugBase('Prof. Dr. A. K. M. Hasan')).toBe('a-k-m-hasan');
    expect(slugBase('Green Life Diagnostic (Dhanmondi)')).toBe('green-life-diagnostic-dhanmondi');
  });

  it('falls back when the name has no Latin letters', () => {
    expect(SLUG_PATTERN.test(slugBase('ডা. রহমান', 'doctor'))).toBe(true);
  });

  it('adds a number when a slug is taken', async () => {
    const used = new Set(['farhana-rahman', 'farhana-rahman-2']);
    await expect(uniqueSlug('farhana-rahman', async (s) => used.has(s))).resolves.toBe('farhana-rahman-3');
  });
});
