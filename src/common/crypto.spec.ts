import { randomBytes } from 'node:crypto';
import { FieldCipher } from './crypto';

describe('FieldCipher', () => {
  const cipher = new FieldCipher(randomBytes(32).toString('base64'));

  it('round-trips Bangla and English text', () => {
    const text = JSON.stringify({ diagnosis: 'Viral fever', advice: 'প্রচুর পানি পান করবেন' });
    const stored = cipher.encrypt(text, 'row-1');
    expect(stored).not.toContain('fever');
    expect(cipher.decrypt(stored, 'row-1')).toBe(text);
  });

  it('uses a fresh IV every time', () => {
    expect(cipher.encrypt('same', 'r')).not.toBe(cipher.encrypt('same', 'r'));
  });

  it('refuses a ciphertext moved to another row or tampered with', () => {
    const stored = cipher.encrypt('secret', 'row-1');
    expect(() => cipher.decrypt(stored, 'row-2')).toThrow();
    const parts = stored.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => cipher.decrypt(parts.join('.'), 'row-1')).toThrow();
  });

  it('rejects a missing or short key', () => {
    expect(() => new FieldCipher(undefined)).toThrow(/CLINICAL_DATA_KEY/);
    expect(() => new FieldCipher(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});
