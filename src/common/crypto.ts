import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Field encryption for clinical content (prescriptions). AES-256-GCM with a random 96-bit IV;
 * the stored text is `v1.<iv>.<tag>.<ciphertext>` in base64url. The key comes from
 * CLINICAL_DATA_KEY (32 bytes, base64). The row's id is bound in as associated data, so a
 * ciphertext copied onto another row fails to decrypt.
 *
 * Key rotation later: add CLINICAL_DATA_KEY_V2, write new rows with key_version 2, and keep
 * the old key for reading until a re-encryption job has moved every row.
 */
export class FieldCipher {
  private readonly key: Buffer;

  constructor(base64Key: string | undefined) {
    if (!base64Key) throw new Error('CLINICAL_DATA_KEY is not set. Generate one with: openssl rand -base64 32');
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('CLINICAL_DATA_KEY must be 32 bytes, base64 encoded');
  }

  encrypt(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
  }

  decrypt(stored: string, aad: string): string {
    const [v, iv, tag, body] = stored.split('.');
    if (v !== 'v1' || !iv || !tag || body === undefined) throw new Error('Unknown ciphertext format');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  }
}
