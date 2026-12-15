/**
 * AES-256-GCM envelope encryption for the TOTP secret at rest.
 *
 * The master key lives only in a Workers Secret (`ENCRYPTION_KEY`, base64 of 32
 * random bytes). Nothing about it is logged, and nothing about it leaves the
 * Worker.
 *
 * Payload format: `v1:<base64( iv(12) || ciphertext || tag )>`
 */

import type { Env } from '../types';
import { base64Decode, base64Encode, utf8 } from '../utils/crypto';
import { errors } from '../utils/response';

export const PREFIX = 'v1:';
export const IV_LENGTH = 12;
export const KEY_BYTES = 32;

/**
 * Imported keys are cached per Env object. Caching on a module-global instead
 * would keep serving the first key seen by the isolate, which silently hides a
 * misconfigured or rotated ENCRYPTION_KEY secret.
 */
const keyCache = new WeakMap<object, Promise<CryptoKey>>();

async function deriveKey(env: Env): Promise<CryptoKey> {
  const secret = env?.ENCRYPTION_KEY;
  if (!secret || typeof secret !== 'string') {
    throw errors.internal('The ENCRYPTION_KEY secret is not configured');
  }

  let raw: Uint8Array;
  try {
    raw = base64Decode(secret);
  } catch {
    throw errors.internal('ENCRYPTION_KEY must be a valid base64 string');
  }
  if (raw.length !== KEY_BYTES) {
    throw errors.internal(
      `ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes for AES-256 (got ${raw.length})`
    );
  }
  return crypto.subtle.importKey(
    'raw',
    raw as unknown as BufferSource,
    'AES-GCM',
    false,
    ['encrypt', 'decrypt']
  );
}

function masterKey(env: Env): Promise<CryptoKey> {
  const hit = keyCache.get(env);
  if (hit) return hit;
  const pending = deriveKey(env);
  // Do not cache a rejection: a later request may bring a corrected secret.
  pending.catch(() => keyCache.delete(env));
  keyCache.set(env, pending);
  return pending;
}

/** Encrypt a UTF-8 string into a self-describing, versioned payload. */
export async function encryptString(env: Env, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    await masterKey(env),
    utf8(plaintext) as unknown as BufferSource
  );
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipher), iv.length);
  return `${PREFIX}${base64Encode(combined)}`;
}

export async function decryptString(env: Env, payload: string): Promise<string> {
  if (typeof payload !== 'string' || !payload.startsWith(PREFIX)) {
    throw errors.internal('Unsupported encryption payload format');
  }
  let combined: Uint8Array;
  try {
    combined = base64Decode(payload.slice(PREFIX.length));
  } catch {
    throw errors.internal('Corrupted encrypted payload');
  }
  if (combined.length <= IV_LENGTH) {
    throw errors.internal('Corrupted encrypted payload');
  }
  const iv = combined.subarray(0, IV_LENGTH);
  const cipher = combined.subarray(IV_LENGTH);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      await masterKey(env),
      cipher as unknown as BufferSource
    );
  } catch {
    // Either the wrong master key or a tampered ciphertext: the GCM tag failed.
    throw errors.internal('Unable to decrypt the stored secret');
  }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(plain);
}

/** Fail fast when the master key secret is missing or malformed (setup calls this). */
export async function assertMasterKeyReady(env: Env): Promise<void> {
  await masterKey(env);
}
