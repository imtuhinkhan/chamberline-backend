/**
 * Readable, stable slugs for public links: /dr/farhana-rahman and /c/green-life-diagnostic.
 * A slug only needs to be unique within its own kind (doctors or organizations).
 */
const TITLES = /^(dr|prof|professor|assoc|asst)\.?\s+/i;

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/;

export function slugBase(name: string, fallback = 'page'): string {
  let s = name.trim();
  while (TITLES.test(s)) s = s.replace(TITLES, '');
  const base = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44)
    .replace(/-+$/, '');
  return base.length >= 3 ? base : `${fallback}-${base || 'x'}`.slice(0, 44);
}

/** Tries `base`, then `base-2`, `base-3` ... until `taken` says no. */
export async function uniqueSlug(base: string, taken: (slug: string) => Promise<boolean>): Promise<string> {
  for (let n = 1; n < 500; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error('Could not find a free slug');
}

/** Slugs that would read badly or collide with words we may want later. */
export const RESERVED_SLUGS = new Set(['admin', 'api', 'app', 'book', 'chamberline', 'help', 'login', 'new', 'settings', 'support', 'www']);
