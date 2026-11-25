import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { CredentialCipher, CredentialCipherError, credentialCipherFromEnvironment } from './credentialCipher';

const oldKey = randomBytes(32);
const newKey = randomBytes(32);
const aad = 'grant:123:test:456';
const plaintext = `fixture-${randomBytes(20).toString('hex')}`;
const oldCipher = () => new CredentialCipher('v1', new Map([['v1', oldKey]]));
const rotatedCipher = () => new CredentialCipher('v2', new Map([['v1', oldKey], ['v2', newKey]]));

test('cipher: randomized authenticated encryption; no plaintext in envelope', () => {
  const cipher = oldCipher();
  const first = cipher.encrypt(plaintext, aad);
  const second = cipher.encrypt(plaintext, aad);
  assert.ok(first !== second && !first.includes(plaintext));
  assert.ok(cipher.decrypt(first, aad) === plaintext && cipher.decrypt(second, aad) === plaintext);
  assert.ok(first.startsWith('1.v1.'));
});

test('cipher: binds account/application/environment/purpose via AAD', () => {
  const cipher = oldCipher();
  const encrypted = cipher.encrypt(plaintext, aad);
  for (const foreign of ['grant:124:test:456', 'grant:123:production:456', 'grant:123:test:457', 'pkce:123:test:456']) {
    assert.throws(() => cipher.decrypt(encrypted, foreign), CredentialCipherError);
  }
});

test('cipher: modification of nonce, ciphertext or GCM tag fails closed', () => {
  const cipher = oldCipher();
  const encrypted = cipher.encrypt(plaintext, aad);
  for (const position of [2, 3, 4]) {
    const parts = encrypted.split('.');
    const bytes = Buffer.from(parts[position], 'base64url');
    bytes[0] ^= 1;
    parts[position] = bytes.toString('base64url');
    assert.throws(() => cipher.decrypt(parts.join('.'), aad), CredentialCipherError);
  }
});

test('cipher: unknown format/key, wrong key and malformed base64 fail with sanitized error', () => {
  const encrypted = oldCipher().encrypt(plaintext, aad);
  const wrong = new CredentialCipher('v1', new Map([['v1', newKey]]));
  assert.throws(() => wrong.decrypt(encrypted, aad), CredentialCipherError);
  for (const value of [encrypted.replace(/^1\./, '2.'), encrypted.replace('.v1.', '.v9.'),
    encrypted + '.', encrypted.replace(/.$/, '='), plaintext, '1.v1.x.x.x']) {
    assert.throws(() => oldCipher().decrypt(value, aad), error => {
      assert.ok(error instanceof CredentialCipherError && !('cause' in error));
      assert.ok(!inspect(error).includes(plaintext));
      return true;
    });
  }
});

test('cipher: versioned rotation retains old reads and rewrap permits retiring old key', () => {
  const old = oldCipher().encrypt(plaintext, aad);
  const rotated = rotatedCipher();
  assert.ok(rotated.decrypt(old, aad) === plaintext);
  const rewrapped = rotated.rewrap(old, aad);
  assert.ok(rewrapped.startsWith('1.v2.'));
  const onlyNew = new CredentialCipher('v2', new Map([['v2', newKey]]));
  assert.ok(onlyNew.decrypt(rewrapped, aad) === plaintext);
  assert.throws(() => onlyNew.decrypt(old, aad), CredentialCipherError);
});

test('cipher: missing/invalid configuration has no implicit defaults or global-token fallback', () => {
  for (const config of [{}, { MP_ACCESS_TOKEN: plaintext },
    { MP_CREDENTIALS_ACTIVE_KEY_ID: 'v2', MP_CREDENTIALS_ENCRYPTION_KEY_V1: oldKey.toString('base64') },
    { MP_CREDENTIALS_ACTIVE_KEY_ID: 'v1', MP_CREDENTIALS_ENCRYPTION_KEY_V1: plaintext },
    { MP_CREDENTIALS_ACTIVE_KEY_ID: 'v1', MP_CREDENTIALS_ENCRYPTION_KEY_V1: randomBytes(31).toString('base64') }]) {
    assert.throws(() => credentialCipherFromEnvironment(config), CredentialCipherError);
  }
  const cipher = credentialCipherFromEnvironment({ MP_CREDENTIALS_ACTIVE_KEY_ID: 'v2',
    MP_CREDENTIALS_ENCRYPTION_KEY_V1: oldKey.toString('base64'), MP_CREDENTIALS_ENCRYPTION_KEY_V2: newKey.toString('base64') });
  assert.ok(cipher.decrypt(oldCipher().encrypt(plaintext, aad), aad) === plaintext);
});

test('cipher: key material is copied and cannot escape JSON/inspect', () => {
  const key = randomBytes(32);
  const original = Buffer.from(key);
  const cipher = new CredentialCipher('v1', new Map([['v1', key]]));
  key.fill(0);
  const encrypted = cipher.encrypt(plaintext, aad);
  const independent = new CredentialCipher('v1', new Map([['v1', original]]));
  assert.ok(independent.decrypt(encrypted, aad) === plaintext);
  assert.equal(JSON.stringify(cipher), '{}');
  assert.ok(!inspect(cipher, { showHidden: true }).includes(original.toString('hex')));
});

test('cipher: rejects invalid key sizes and bounded plaintext/context', () => {
  for (const size of [0, 16, 31, 33, 64]) {
    assert.throws(() => new CredentialCipher('v1', new Map([['v1', randomBytes(size)]])), CredentialCipherError);
  }
  for (const value of ['', 'x'.repeat(32769)]) assert.throws(() => oldCipher().encrypt(value, aad), CredentialCipherError);
  assert.throws(() => oldCipher().encrypt(plaintext, ''), CredentialCipherError);
});
