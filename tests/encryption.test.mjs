import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import enc from '../.build-cjs/src/services/encryption.js';

globalThis.crypto ??= nodeCrypto.webcrypto;
const { encryptString, decryptString, assertMasterKeyReady, PREFIX, IV_LENGTH, KEY_BYTES } = enc;

/** Each fake env carries its own distinct master key. */
function fakeEnv(keyBytes = nodeCrypto.randomBytes(KEY_BYTES)) {
  return { ENCRYPTION_KEY: keyBytes.toString('base64') };
}

test('AES-256-GCM round trip', async () => {
  const env = fakeEnv();
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXPAB';
  const payload = await encryptString(env, secret);
  assert.ok(payload.startsWith(PREFIX));
  assert.ok(!payload.includes(secret), 'ciphertext must not contain the plaintext');
  assert.equal(await decryptString(env, payload), secret);
});

test('unicode survives the round trip', async () => {
  const env = fakeEnv();
  const text = '密钥 🔑 — 日本語 — nl';
  assert.equal(await decryptString(env, await encryptString(env, text)), text);
});

test('a random IV makes each ciphertext unique', async () => {
  const env = fakeEnv();
  const a = await encryptString(env, 'same-input');
  const b = await encryptString(env, 'same-input');
  assert.notEqual(a, b);
  assert.equal(await decryptString(env, a), await decryptString(env, b));
});

test('tampered ciphertext is rejected by the GCM tag', async () => {
  const env = fakeEnv();
  const payload = await encryptString(env, 'important-secret');
  const buf = Buffer.from(payload.slice(PREFIX.length), 'base64');
  buf[buf.length - 1] ^= 0xff; // flip a bit of the auth tag
  await assert.rejects(() => decryptString(env, `${PREFIX}${buf.toString('base64')}`), /decrypt/i);

  const iv = Buffer.from(payload.slice(PREFIX.length), 'base64');
  iv[0] ^= 0xff; // flip a bit of the IV
  await assert.rejects(() => decryptString(env, `${PREFIX}${iv.toString('base64')}`), /decrypt/i);
});

test('a different master key cannot decrypt', async () => {
  const payload = await encryptString(fakeEnv(), 'secret');
  await assert.rejects(() => decryptString(fakeEnv(), payload), /decrypt/i);
});

test('payload format problems are reported, not guessed around', async () => {
  const env = fakeEnv();
  await assert.rejects(() => decryptString(env, 'plain-text'), /format/i);
  await assert.rejects(() => decryptString(env, 'v2:AAAA'), /format/i);
  await assert.rejects(() => decryptString(env, `${PREFIX}!!not base64!!`), /corrupted/i);
  await assert.rejects(() => decryptString(env, `${PREFIX}c2hvcnQ=`), /corrupted/i);
});

test('a missing or malformed ENCRYPTION_KEY fails loudly', async () => {
  await assert.rejects(() => encryptString({ ENCRYPTION_KEY: '' }, 'x'), /ENCRYPTION_KEY/);
  await assert.rejects(() => encryptString({ ENCRYPTION_KEY: 'short' }, 'x'), /ENCRYPTION_KEY/);
  // 16 bytes is AES-128, not the AES-256 this project requires
  await assert.rejects(
    () => encryptString({ ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') }, 'x'),
    /32 bytes/
  );
  await assert.rejects(() => assertMasterKeyReady({ ENCRYPTION_KEY: undefined }), /ENCRYPTION_KEY/);
});

test('the key cache is per env, never global', async () => {
  const a = fakeEnv();
  const b = fakeEnv();
  const fromA = await encryptString(a, 'shared plaintext');
  const fromB = await encryptString(b, 'shared plaintext');
  assert.notEqual(fromA, fromB);
  assert.equal(await decryptString(a, fromA), 'shared plaintext');
  assert.equal(await decryptString(b, fromB), 'shared plaintext');
  await assert.rejects(() => decryptString(a, fromB), /decrypt/i);
});

test('constants match the specification', () => {
  assert.equal(KEY_BYTES, 32); // AES-256
  assert.equal(IV_LENGTH, 12); // GCM standard nonce length
});
