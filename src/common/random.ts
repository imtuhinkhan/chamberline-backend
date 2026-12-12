import { randomBytes, randomInt } from 'node:crypto';

/** 128-bit unguessable token for patient links. */
export const publicToken = () => randomBytes(16).toString('base64url');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** Short code for waiting-room displays; no look-alike characters. */
export function shortCode(length = 6): string {
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .slice(0, 40);
  return `${base || 'org'}-${shortCode(4).toLowerCase()}`;
}
