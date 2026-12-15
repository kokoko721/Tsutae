import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import v from '../.build-cjs/src/utils/validation.js';
import c from '../.build-cjs/src/utils/crypto.js';
import t from '../.build-cjs/src/utils/time.js';

const { parseTotpCode, requireString, validateTheme, validateTimezone, validateArticleId, sanitizeTitle } = v;
const { base32Encode, base32Decode, timingSafeEqual, base64Encode, base64Decode } = c;

test('TOTP codes must be exactly six digits', () => {
  assert.equal(parseTotpCode('085142'), '085142');
  assert.equal(parseTotpCode(' 085 142 '), '085142');
  assert.throws(() => parseTotpCode('12345'), /6 digits/);
  assert.throws(() => parseTotpCode('abcdef'), /6 digits/);
  assert.throws(() => parseTotpCode(null), /Missing TOTP code header/);
});

test('title and content must be present strings within bounds', () => {
  assert.equal(requireString({ title: ' hi ' }, 'title', { min: 1, max: 300 }), 'hi');
  assert.throws(() => requireString({ title: '' }, 'title', { min: 1, max: 300 }), /must not be empty/);
  assert.throws(() => requireString({ title: 42 }, 'title', { min: 1, max: 300 }), /must be a string/);
  assert.throws(() => requireString({}, 'title', { min: 1, max: 300 }), /must be a string/);
  assert.throws(() => requireString({ title: 'x'.repeat(301) }, 'title', { min: 1, max: 300 }), /exceeds/);
  assert.throws(() => requireString({ content: 'a\u0000b' }, 'content', { min: 1, max: 10 }), /illegal characters/);
});

test('theme is whitelisted', () => {
  for (const good of ['light', 'dark', 'system']) assert.equal(validateTheme(good), good);
  for (const bad of ['neon', 'LIGHT', '', null, undefined, 1]) {
    assert.throws(() => validateTheme(bad), /light, dark, system/, String(bad));
  }
});

test('only IANA zone names pass, numeric offsets are refused', () => {
  for (const good of ['UTC', 'Asia/Shanghai', 'Asia/Taipei', 'Asia/Tokyo', 'Europe/London', 'America/New_York']) {
    assert.equal(validateTimezone(good), good, good);
  }
  // The spec explicitly wants IANA names instead of fixed UTC offsets.
  for (const bad of ['+08:00', '-0500', 'UTC+8', 'GMT+1', 'Z', 'Asia/Shanghaux', 'Not/AZone', '', '  ', 8, null]) {
    assert.throws(() => validateTimezone(bad), /IANA/, `${String(bad)} must be rejected`);
  }
});

test('article ids are restricted to a safe charset (no path traversal)', () => {
  assert.equal(validateArticleId('a1b2c3d4e5f6a7b8'), 'a1b2c3d4e5f6a7b8');
  for (const bad of ['../../etc/passwd', 'short', 'AB', 'a1b2c3d4e5f6a7b8;rm', 'a'.repeat(80)]) {
    assert.throws(() => validateArticleId(bad), /Malformed article id/, bad);
  }
});

test('control characters are stripped from stored titles', () => {
  assert.equal(sanitizeTitle('正常标题\u0000\u0007'), '正常标题');
  assert.equal(sanitizeTitle('x'.repeat(400)).length, 300);
});

test('base32 round trips (RFC 4648 alphabet, unpadded)', () => {
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  const encoded = base32Encode(bytes);
  assert.match(encoded, /^[A-Z2-7]+$/);
  assert.deepEqual([...base32Decode(encoded)], [...bytes]);
  assert.equal(base32Encode(new TextEncoder().encode('foobar')), 'MZXW6YTBOI');
  assert.throws(() => base32Decode('1!3'), /invalid base32/);
});

test('base64 round trips without Buffer', () => {
  const bytes = new Uint8Array([...Array(64)].map((_, i) => i));
  assert.deepEqual([...base64Decode(base64Encode(bytes))], [...bytes]);
});

test('timingSafeEqual compares content, not length only', () => {
  assert.equal(timingSafeEqual('085142', '085142'), true);
  assert.equal(timingSafeEqual('085142', '085143'), false);
  assert.equal(timingSafeEqual('085142', '08514'), false);
});

test('timezone validation agrees with the archive formatter', () => {
  assert.equal(t.isValidTimezone('+08:00'), false);
  assert.equal(t.isValidTimezone('Asia/Shanghai'), true);
  // an invalid zone must not silently change how times are rendered
  const parts = t.zonedParts(1765722600, '+08:00');
  assert.deepEqual([parts.hour, parts.minute], [t.zonedParts(1765722600, 'UTC').hour, 30]);
});
