/**
 * RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30 s period) on top of the Web Crypto API.
 *
 *  - secret: 256 bit CSPRNG, Base32 encoded (RFC 4648, unpadded);
 *  - SHA1 so every mainstream authenticator app stays compatible;
 *  - cleartext exists only in memory and is returned to the browser exactly
 *    once, during initialization or rotation;
 *  - at rest it is AES-256-GCM encrypted in D1 (see services/encryption.ts);
 *  - replay protection is an atomic, monotonic time-step claim.
 */

import type { Env } from '../types';
import { base32Decode, base32Encode, randomBytes, timingSafeEqual } from '../utils/crypto';
import { errors } from '../utils/response';
import { decryptString, encryptString } from './encryption';
import * as q from '../database/queries';
import { CONFIG_KEYS } from './config';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_HASH = 'SHA-1';
export const TOTP_URI_ALGORITHM = 'SHA1';
export const TOTP_SECRET_BYTES = 32; // 256 bit (>= required 160 bit)
/** Clock drift tolerance: step-1, step, step+1 are considered. */
export const TOTP_WINDOW = 1;

export interface TotpSpec {
  secret: string;
  otpauthUri: string;
  issuer: string;
  accountLabel: string;
  digits: number;
  period: number;
  algorithm: string;
}

export function currentStep(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

export function generateSecret(): string {
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

/** RFC 4226 dynamic truncation of an HMAC-SHA1 value. */
export async function hotp(
  secretBase32: string,
  counter: number,
  digits: number = TOTP_DIGITS
): Promise<string> {
  let keyBytes: Uint8Array;
  try {
    keyBytes = base32Decode(secretBase32);
  } catch {
    throw errors.internal('Stored TOTP secret is not valid Base32');
  }
  // RFC 4226/6238: the secret must be at least the hash output length.
  if (keyBytes.length < 20) {
    throw errors.internal('TOTP secret is shorter than the RFC 6238 minimum');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes as unknown as BufferSource,
    { name: 'HMAC', hash: TOTP_HASH },
    false,
    ['sign']
  );

  // 8 byte big-endian counter (safe past 2^32 steps).
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setUint32(0, Math.floor(counter / 4294967296), false);
  view.setUint32(4, counter >>> 0, false);

  const mac = new Uint8Array(
    await crypto.subtle.sign('HMAC', cryptoKey, buffer as unknown as BufferSource)
  );
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * Verify a code; returns the matching time step (needed to claim it) or null.
 */
export async function verifyCode(
  secretBase32: string,
  code: string,
  step: number = currentStep()
): Promise<number | null> {
  if (!/^[0-9]{6}$/.test(code)) return null;
  for (let drift = -TOTP_WINDOW; drift <= TOTP_WINDOW; drift += 1) {
    const candidate = step + drift;
    if (candidate < 0) continue;
    if (timingSafeEqual(await hotp(secretBase32, candidate), code)) return candidate;
  }
  return null;
}

/** RFC 6238 style otpauth URI. */
export function buildOtpauthUri(input: { secret: string; issuer: string; accountLabel: string }): string {
  const issuer = input.issuer || 'NEWS';
  const label = `${issuer}:${input.accountLabel}`;
  const query = new URLSearchParams({
    secret: input.secret,
    issuer,
    algorithm: TOTP_URI_ALGORITHM,
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${query.toString()}`;
}

function toSpec(secret: string, issuer: string, accountLabel: string): TotpSpec {
  return {
    secret,
    otpauthUri: buildOtpauthUri({ secret, issuer, accountLabel }),
    issuer,
    accountLabel,
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    algorithm: TOTP_URI_ALGORITHM,
  };
}

// ---------------------------------------------------------------------------
// persistence
// ---------------------------------------------------------------------------

export interface StoredTotp {
  secret: string;
  verified: boolean;
  lastUsedStep: number | null;
}

export async function hasSecret(env: Env): Promise<boolean> {
  const row = await q.readSecurity(env);
  return Boolean(row && row.encrypted_totp_secret);
}

export async function loadSecret(env: Env): Promise<StoredTotp | null> {
  const row = await q.readSecurity(env);
  if (!row || !row.encrypted_totp_secret) return null;
  return {
    secret: await decryptString(env, row.encrypted_totp_secret),
    verified: row.totp_verified === 1,
    lastUsedStep: row.last_used_totp_step,
  };
}

/** STEP 02: mint a fresh secret, store it encrypted, hand cleartext back once. */
export async function provisionSecret(
  env: Env,
  accountLabel: string,
  issuer: string
): Promise<TotpSpec> {
  const secret = generateSecret();
  const encrypted = await encryptString(env, secret);
  await q.ensureSecurityRow(env);
  // A regenerated secret must not inherit an old replay watermark or a stale
  // "verified" flag.
  await q.writeTotpSecret(env, encrypted, { resetWatermark: true, verified: false });
  return toSpec(secret, issuer, accountLabel);
}

/**
 * Marks STEP 03 as verified and atomically claims the time step, so the code
 * typed into the wizard cannot be replayed — here or against the upload API.
 * Returns false when that step had already been spent.
 */
export async function markVerified(env: Env, claimedStep: number): Promise<boolean> {
  await q.ensureSecurityRow(env);
  const claimed = await claimStep(env, claimedStep);
  if (!claimed) return false;
  await q.markTotpVerified(env);
  return true;
}

export async function claimStep(env: Env, step: number): Promise<boolean> {
  return q.claimTotpStep(env, step);
}

export async function lastUsedStep(env: Env): Promise<number | null> {
  return q.lastUsedTotpStep(env);
}

// ---------------------------------------------------------------------------
// rotation (settings page): stage a pending secret, only commit after proof
// ---------------------------------------------------------------------------

export async function stagePendingSecret(
  env: Env,
  accountLabel: string,
  issuer: string
): Promise<TotpSpec> {
  const secret = generateSecret();
  const encrypted = await encryptString(env, secret);
  await q.configSet(env, CONFIG_KEYS.pendingEncryptedSecret, encrypted);
  await q.configSet(env, CONFIG_KEYS.pendingSecretLabel, accountLabel);
  await q.configSet(env, CONFIG_KEYS.pendingSecretCreatedAt, String(nowTs()));
  return toSpec(secret, issuer, accountLabel);
}

export async function getPendingSecret(env: Env): Promise<{ secret: string; accountLabel: string } | null> {
  const encrypted = await q.configGet(env, CONFIG_KEYS.pendingEncryptedSecret);
  if (!encrypted) return null;
  const createdAt = Number.parseInt(
    (await q.configGet(env, CONFIG_KEYS.pendingSecretCreatedAt)) ?? '0',
    10
  );
  if (!createdAt || nowTs() - createdAt > 600) {
    await clearPendingSecret(env);
    return null;
  }
  const accountLabel = (await q.configGet(env, CONFIG_KEYS.pendingSecretLabel)) ?? 'owner';
  return { secret: await decryptString(env, encrypted), accountLabel };
}

export async function clearPendingSecret(env: Env): Promise<void> {
  await q.configDelete(env, CONFIG_KEYS.pendingEncryptedSecret);
  await q.configDelete(env, CONFIG_KEYS.pendingSecretLabel);
  await q.configDelete(env, CONFIG_KEYS.pendingSecretCreatedAt);
}

/**
 * Commit a rotation: the new secret becomes active and the watermark is reset,
 * which instantly invalidates every code produced by the old secret.
 */
export async function commitPendingSecret(env: Env, issuer: string, claimedStep: number): Promise<void> {
  const pendingEncrypted = await q.configGet(env, CONFIG_KEYS.pendingEncryptedSecret);
  if (!pendingEncrypted) throw errors.badRequest('No pending TOTP secret to apply');
  await q.ensureSecurityRow(env);
  await q.writeTotpSecret(env, pendingEncrypted, { resetWatermark: true, verified: true });
  await q.claimTotpStep(env, claimedStep);
  await clearPendingSecret(env);
  void issuer;
}

export async function isVerified(env: Env): Promise<boolean> {
  const row = await q.readSecurity(env);
  return Boolean(row && row.totp_verified === 1);
}

function nowTs(): number {
  return Math.floor(Date.now() / 1000);
}
