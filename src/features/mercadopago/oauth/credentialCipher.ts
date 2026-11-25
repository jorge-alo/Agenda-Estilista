import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_ID = /^v[1-9][0-9]{0,2}$/;
const MAX_BYTES = 32768;

export class CredentialCipherError extends Error {
  constructor() { super('MP_CREDENTIAL_CIPHER_UNAVAILABLE'); this.name = 'CredentialCipherError'; }
}

function decode(value: string, length?: number): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new CredentialCipherError();
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value || (length !== undefined && decoded.length !== length)) {
    throw new CredentialCipherError();
  }
  return decoded;
}

// No environment/file reads at import time; keyring injected by future application wiring.
// JS private fields prevent accidental key exposure via JSON.stringify or util.inspect.
export class CredentialCipher {
  #keys = new Map<string, Buffer>();
  #activeKeyId: string;

  constructor(activeKeyId: string, keys: ReadonlyMap<string, Buffer>) {
    if (!KEY_ID.test(activeKeyId) || !keys.has(activeKeyId)) throw new CredentialCipherError();
    for (const [id, key] of keys) {
      if (!KEY_ID.test(id) || !Buffer.isBuffer(key) || key.length !== 32) throw new CredentialCipherError();
      this.#keys.set(id, Buffer.from(key));
    }
    this.#activeKeyId = activeKeyId;
  }

  encrypt(plaintext: string, context: string): string {
    try {
      if (typeof plaintext !== 'string' || !plaintext.length || Buffer.byteLength(plaintext) > MAX_BYTES
        || typeof context !== 'string' || !context.length || context.length > 1024) throw new CredentialCipherError();
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.#keys.get(this.#activeKeyId)!, nonce);
      cipher.setAAD(Buffer.from(`agendaok:mp-oauth:1:${context}`, 'utf8'));
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return ['1', this.#activeKeyId, nonce.toString('base64url'), encrypted.toString('base64url'),
        cipher.getAuthTag().toString('base64url')].join('.');
    } catch { throw new CredentialCipherError(); }
  }

  decrypt(envelope: string, context: string): string {
    try {
      if (typeof envelope !== 'string' || envelope.length > 45000
        || typeof context !== 'string' || !context.length || context.length > 1024) throw new CredentialCipherError();
      const parts = envelope.split('.');
      if (parts.length !== 5 || parts[0] !== '1' || !KEY_ID.test(parts[1])) throw new CredentialCipherError();
      const key = this.#keys.get(parts[1]);
      if (!key) throw new CredentialCipherError();
      const decipher = createDecipheriv('aes-256-gcm', key, decode(parts[2], 12));
      decipher.setAAD(Buffer.from(`agendaok:mp-oauth:1:${context}`, 'utf8'));
      decipher.setAuthTag(decode(parts[4], 16));
      return Buffer.concat([decipher.update(decode(parts[3])), decipher.final()]).toString('utf8');
    } catch { throw new CredentialCipherError(); }
  }

  // Re-encrypt with the active key while retaining older keys for reads/backup recovery.
  rewrap(envelope: string, context: string): string {
    return this.encrypt(this.decrypt(envelope, context), context);
  }
}

export function credentialCipherFromEnvironment(env: Readonly<Record<string, string | undefined>>): CredentialCipher {
  try {
    const active = env.MP_CREDENTIALS_ACTIVE_KEY_ID;
    if (!active || !KEY_ID.test(active)) throw new CredentialCipherError();
    const keys = new Map<string, Buffer>();
    for (const [name, value] of Object.entries(env)) {
      const match = /^MP_CREDENTIALS_ENCRYPTION_KEY_(V[1-9][0-9]{0,2})$/.exec(name);
      if (!match) continue;
      if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new CredentialCipherError();
      const key = Buffer.from(value, 'base64');
      if (key.length !== 32 || key.toString('base64') !== value) throw new CredentialCipherError();
      keys.set(match[1].toLowerCase(), key);
    }
    return new CredentialCipher(active, keys);
  } catch { throw new CredentialCipherError(); }
}
