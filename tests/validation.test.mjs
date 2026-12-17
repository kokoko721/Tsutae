import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import v from '../.build-cjs/src/utils/validation.js';
import c from '../.build-cjs/src/utils/crypto.js';
import t from '../.build-cjs/src/utils/time.js';

const { parseTotpCode, requireString, validateTheme, validateTimezone, validateArticleId, sanitizeTitle, validateNickname, validateBoolean, validateVisibility, validateUserIds, validateAclKind, validateLevelIds, validateDefaultReadersMode, validateBanDays, validateComment, validateLevelName, validateLevelColor } = v;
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

test('nicknames are trimmed, bounded and free of control characters', () => {
  assert.equal(validateNickname('  千早AN  '), '千早AN');
  assert.equal(validateNickname('a  b'), 'a b');
  assert.equal(validateNickname('x'.repeat(30)).length, 30);
  assert.throws(() => validateNickname(''), /must not be empty/);
  assert.throws(() => validateNickname('   '), /must not be empty/);
  assert.throws(() => validateNickname('x'.repeat(31)), /exceeds 30/);
  assert.throws(() => validateNickname(42), /must be a string/);
  assert.throws(() => validateNickname('a\u0007b'), /illegal characters/);
});

test('public access flag must be a real boolean', () => {
  assert.equal(validateBoolean(true, 'public_access'), true);
  assert.equal(validateBoolean(false, 'public_access'), false);
  assert.throws(() => validateBoolean('true', 'public_access'), /must be a boolean/);
  assert.throws(() => validateBoolean(1, 'public_access'), /must be a boolean/);
});

test('article visibility is whitelisted', () => {
  for (const good of ['default', 'whitelist', 'blacklist']) assert.equal(validateVisibility(good), good);
  for (const bad of ['public', 'private', '', null, 1]) {
    assert.throws(() => validateVisibility(bad), /default, whitelist, blacklist/, String(bad));
  }
});

test('black/white list ids are unique integers, -1 is the guest', () => {
  assert.deepEqual(validateUserIds([3, 1, 3]), [3, 1]);
  assert.deepEqual(validateUserIds([-1, 2]), [-1, 2]);
  assert.deepEqual(validateUserIds([]), []);
  assert.throws(() => validateUserIds('1'), /must be an array/);
  assert.throws(() => validateUserIds([0]), /integer ids/);
  assert.throws(() => validateUserIds([-2]), /integer ids/);
  assert.throws(() => validateUserIds([1.5]), /integer ids/);
  assert.throws(() => validateUserIds(['2']), /integer ids/);
});

test('acl kind, level ids and default readers mode are whitelisted', () => {
  assert.equal(validateAclKind('user'), 'user');
  assert.equal(validateAclKind('level'), 'level');
  assert.throws(() => validateAclKind('group'), /user, level/);
  assert.deepEqual(validateLevelIds([0, 2, 2]), [0, 2]);
  assert.deepEqual(validateLevelIds([-1, 0]), [-1, 0]);
  assert.throws(() => validateLevelIds([-2]), /integer ids/);
  for (const good of ['site', 'user_whitelist', 'user_blacklist', 'level_whitelist', 'level_blacklist']) {
    assert.equal(validateDefaultReadersMode(good), good);
  }
  assert.throws(() => validateDefaultReadersMode('public'), /mode must be one of/);
});

test('ban length is bounded days or permanent', () => {
  assert.equal(validateBanDays(7), 7);
  assert.equal(validateBanDays(null), null);
  assert.throws(() => validateBanDays(0), /between 1 and 3650/);
  assert.throws(() => validateBanDays('7'), /between 1 and 3650/);
  assert.throws(() => validateBanDays(undefined), /between 1 and 3650/);
});

test('comments are trimmed, bounded, and plain text', () => {
  assert.equal(validateComment('  写得好  '), '写得好');
  assert.equal(validateComment('第一行\n第二行'), '第一行\n第二行');
  assert.throws(() => validateComment('   '), /must not be empty/);
  assert.throws(() => validateComment('x'.repeat(1001)), /exceeds 1000/);
  assert.throws(() => validateComment(42), /must be a string/);
});

test('custom level name and seal colour', () => {
  assert.equal(validateLevelName('  元老  '), '元老');
  assert.throws(() => validateLevelName(''), /1-12/);
  assert.throws(() => validateLevelName('x'.repeat(13)), /1-12/);
  for (const c of ['green', 'blue', 'red', 'pink']) assert.equal(validateLevelColor(c), c);
  assert.throws(() => validateLevelColor('gold'), /green, blue, red, pink/);
});

test('bidi and zero-width spoofing characters are refused in display text', () => {
  assert.throws(() => validateNickname('abc\u202edef'), /illegal/);
  assert.throws(() => validateNickname('a\u200bb'), /illegal/);
  assert.throws(() => validateLevelName('元\u2066老'), /illegal/);
  assert.throws(() => validateComment('回复 \u202e@admin'), /illegal/);
});
