import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Secrets at rest: AES-256-GCM. Key = WRESTLARR_SECRET_KEY (hashed) or an auto-generated 0600 key file.
// Stored form: "enc:v1:<iv>:<tag>:<ciphertext>" (base64url).
export const MASK = '********';
const PREFIX = 'enc:v1:';

export class SecretBox {
  private key: Buffer;
  constructor(key: Buffer) { this.key = key; }

  static load(configDir: string, envKey?: string): SecretBox {
    if (envKey) return new SecretBox(crypto.createHash('sha256').update(envKey).digest());
    fs.mkdirSync(configDir, { recursive: true });
    const file = path.join(configDir, 'secret.key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
    return new SecretBox(Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64'));
  }

  encrypt(plain: string): string {
    if (plain.startsWith(PREFIX)) return plain;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return PREFIX + [iv, c.getAuthTag(), ct].map((b) => b.toString('base64url')).join(':');
  }

  decrypt(stored: string): string {
    if (!stored.startsWith(PREFIX)) return stored; // legacy / plain
    const [iv, tag, ct] = stored.slice(PREFIX.length).split(':').map((s) => Buffer.from(s, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  }

  /** Encrypt the named fields of a config object (for storage). Masked values keep the previous stored value. */
  seal<T extends Record<string, any>>(config: T, secretFields: string[], previous?: Record<string, any>): T {
    const out: Record<string, any> = { ...config };
    for (const f of secretFields) {
      const v = out[f];
      if (v === MASK || v === undefined) { if (previous?.[f] !== undefined) out[f] = previous[f]; else delete out[f]; }
      else if (typeof v === 'string' && v !== '') out[f] = this.encrypt(v);
    }
    return out as T;
  }

  /** Decrypt secret fields for server-side use. Never send the result to the frontend. */
  open<T extends Record<string, any>>(config: T, secretFields: string[]): T {
    const out: Record<string, any> = { ...config };
    for (const f of secretFields) if (typeof out[f] === 'string') out[f] = this.decrypt(out[f]);
    return out as T;
  }

  /** Public view: secrets replaced by a mask. */
  mask<T extends Record<string, any>>(config: T, secretFields: string[]): T {
    const out: Record<string, any> = { ...config };
    for (const f of secretFields) if (out[f]) out[f] = MASK;
    return out as T;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt:${salt.toString('base64url')}:${hash.toString('base64url')}`;
}
export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, s, h] = stored.split(':');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(h, 'base64url');
  const actual = crypto.scryptSync(password, Buffer.from(s, 'base64url'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
