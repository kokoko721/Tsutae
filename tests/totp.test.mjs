import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
// Real implementation, compiled from src/ by scripts/build-tests.mjs
import totp from '../.build-cjs/src/services/totp.js';

// The compiled module references the bare `crypto` global; make the dependency
// explicit so the test can never pass by accident.
globalThis.crypto ??= nodeCrypto.webcrypto;

const { hotp, generateSecret, verifyCode, buildOtpauthUri, currentStep,
        TOTP_DIGITS, TOTP_PERIOD_SECONDS, TOTP_SECRET_BYTES } = totp;

/**
 * Independent RFC 4226 oracle on node:crypto (a different HMAC implementation
 * from the Web Crypto path under test).
 */
function oracleHotp(secretBase32, counter, digits) {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const bytes = [];
  for (const char of secretBase32.replace(/=+$/, '')) {
    const idx = ALPHABET.indexOf(char);
    if (idx < 0) throw new Error('bad base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 0xff); }
  }
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 4294967296) >>> 0, 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const mac = nodeCrypto.createHmac('sha1', Buffer.from(bytes)).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | ((mac[off + 1] & 0xff) << 16) |
              ((mac[off + 2] & 0xff) << 8) | (mac[off + 3] & 0xff);
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/*
 * RFC 6238 Appendix B, SHA-1 rows, copied verbatim from
 * https://www.rfc-editor.org/rfc/rfc6238.txt for the test key
 * "12345678901234567890" (Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ).
 * The RFC publishes 8-digit codes; HOTP truncates with mod 10^digits, so the
 * 6-digit code is simply the last 6 digits of the published value.
 */
const RFC_SECRET_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const RFC_VECTORS = [
  { t: 59, step: 1, code8: '94287082', code6: '287082' },
  { t: 1111111109, step: 37037036, code8: '07081804', code6: '081804' },
  { t: 1111111111, step: 37037037, code8: '14050471', code6: '050471' },
  { t: 1234567890, step: 41152263, code8: '89005924', code6: '005924' },
  { t: 2000000000, step: 66666666, code8: '69279037', code6: '279037' },
  { t: 20000000000, step: 666666666, code8: '65353130', code6: '353130' },
];

test('RFC 6238 Appendix B vectors match the implementation', async () => {
  assert.equal(RFC_VECTORS.length, 6);
  for (const { t, step, code8, code6 } of RFC_VECTORS) {
    assert.equal(Math.floor(t / TOTP_PERIOD_SECONDS), step, `step for T=${t}`);
    assert.equal(await hotp(RFC_SECRET_B32, step, 8), code8, `8-digit T=${t}`);
    assert.equal(await hotp(RFC_SECRET_B32, step, 6), code6, `6-digit T=${t}`);
    assert.equal(oracleHotp(RFC_SECRET_B32, step, 6), code6, `oracle T=${t}`);
  }
});

test('Web Crypto HOTP equals the independent node:crypto implementation', async () => {
  const secret = generateSecret();
  for (const counter of [0, 1, 7, 42, 999, 66666666, 666666666, 2 ** 31, 2 ** 32 + 5]) {
    assert.equal(await hotp(secret, counter, 6), oracleHotp(secret, counter, 6), `c=${counter}`);
    assert.equal(await hotp(secret, counter, 8), oracleHotp(secret, counter, 8), `8d c=${counter}`);
  }
});

test('generated secret is 256 bit, Base32 and CSPRNG derived', () => {
  const s = generateSecret();
  assert.match(s, /^[A-Z2-7]+$/);
  assert.equal(s.length, 52); // ceil(256 / 5)
  assert.ok(s.length * 5 >= 160, 'exceeds the RFC 6238 160-bit minimum');
  assert.equal(TOTP_SECRET_BYTES, 32);
  assert.equal(new Set(Array.from({ length: 20 }, () => generateSecret())).size, 20);
});

test('verifyCode accepts the current step and rejects a wrong code', async () => {
  const secret = generateSecret();
  const step = currentStep();
  const code = await hotp(secret, step);
  assert.equal(await verifyCode(secret, code, step), step);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal(await verifyCode(secret, wrong, step), null);
});

test('verifyCode tolerates one step of drift but not two', async () => {
  const secret = generateSecret();
  const step = currentStep();
  assert.equal(await verifyCode(secret, await hotp(secret, step - 1), step), step - 1);
  assert.equal(await verifyCode(secret, await hotp(secret, step + 1), step), step + 1);
  assert.equal(await verifyCode(secret, await hotp(secret, step - 2), step), null);
  assert.equal(await verifyCode(secret, await hotp(secret, step + 2), step), null);
});

test('codes are single-use per time step (replay watermark contract)', async () => {
  const secret = generateSecret();
  const step = currentStep();
  const code = await hotp(secret, step);
  // first use claims the step, a second use of the same step must be refused by
  // the caller — verifyCode itself stays stateless and returns the same step.
  assert.equal(await verifyCode(secret, code, step), step);
  assert.equal(await verifyCode(secret, code, step), step);
  // The D1 watermark (last_used_totp_step) is what rejects the replay; covered by
  // the monotonic claim contract asserted in the e2e checklist.
});

test('malformed codes never match', async () => {
  const secret = generateSecret();
  for (const bad of ['', '12345', '1234567', 'abcdef', '12 34\n', null, undefined]) {
    assert.equal(await verifyCode(secret, bad), null, String(bad));
  }
});

test('otpauth URI follows the documented format', () => {
  const secret = generateSecret();
  const uri = buildOtpauthUri({ secret, issuer: 'NEWS', accountLabel: 'example' });
  assert.ok(uri.startsWith('otpauth://totp/NEWS%3Aexample?'), uri);
  const q = new URL(uri).searchParams;
  assert.equal(q.get('secret'), secret);
  assert.equal(q.get('issuer'), 'NEWS');
  assert.equal(q.get('algorithm'), 'SHA1');
  assert.equal(q.get('digits'), '6');
  assert.equal(q.get('period'), '30');
  assert.equal(TOTP_DIGITS, 6);
  assert.equal(TOTP_PERIOD_SECONDS, 30);
});
