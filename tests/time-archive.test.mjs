import test from 'node:test';
import assert from 'node:assert/strict';
import archive from '../.build-cjs/src/services/archive.js';
import time from '../.build-cjs/src/utils/time.js';

const { buildArchiveTree } = archive;
const { zonedParts, formatClock, isValidTimezone, utcParts, pad2 } = time;

// 2026-12-14T14:30:00Z == 2026-12-14 22:30 in Asia/Shanghai
const T = Math.floor(Date.parse('2026-12-14T14:30:00Z') / 1000);

test('archive groups by the configured zone, not by UTC', () => {
  const p = zonedParts(T, 'Asia/Shanghai');
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute], [2026, 12, 14, 22, 30]);
  assert.equal(formatClock(T, 'Asia/Shanghai'), '22:30');
  assert.equal(formatClock(T, 'UTC'), '14:30');
  assert.equal(formatClock(T, 'America/New_York'), '09:30');
});

test('R2 keys are built from UTC parts', () => {
  const p = utcParts(T);
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute, p.second], [2026, 12, 14, 14, 30, 0]);
  assert.equal(pad2(7), '07');
});

test('tree is year -> month -> day -> time, newest first at each level', () => {
  const rows = [
    { id: 'a1', title: 'Dec 14 late', created_at: Math.floor(Date.parse('2026-12-14T14:30:00Z') / 1000) },
    { id: 'a2', title: 'Dec 14 early', created_at: Math.floor(Date.parse('2026-12-14T01:20:00Z') / 1000) },
    { id: 'a3', title: 'Dec 13', created_at: Math.floor(Date.parse('2026-12-13T06:00:00Z') / 1000) },
    { id: 'a4', title: 'Nov 30', created_at: Math.floor(Date.parse('2026-11-30T10:00:00Z') / 1000) },
    { id: 'a5', title: 'last year', created_at: Math.floor(Date.parse('2025-12-01T10:00:00Z') / 1000) },
  ];
  const years = buildArchiveTree(rows, 'UTC');
  assert.deepEqual(years.map((y) => y.year), [2026, 2025]);
  assert.deepEqual(years[0].months.map((m) => m.month), [12, 11]);
  const dec = years[0].months[0];
  assert.deepEqual(dec.days.map((d) => d.day), [14, 13]);
  const d14 = dec.days[0];
  assert.equal(d14.items.length, 2, 'multiple articles on the same day are kept');
  assert.deepEqual(d14.items.map((i) => i.time), ['14:30', '01:20'], 'same day sorted desc by upload time');
  assert.deepEqual(d14.items.map((i) => i.id), ['a1', 'a2']);
});

test('a day boundary in the local zone moves the article to another day', () => {
  // 2026-12-14T17:00:00Z is already 2026-12-15 01:00 in Asia/Shanghai
  const rows = [{ id: 'b1', title: 'x', created_at: Math.floor(Date.parse('2026-12-14T17:00:00Z') / 1000) }];
  const years = buildArchiveTree(rows, 'Asia/Shanghai');
  assert.equal(years[0].months[0].days[0].day, 15);
  assert.equal(years[0].months[0].days[0].items[0].time, '01:00');
  const utcTree = buildArchiveTree(rows, 'UTC');
  assert.equal(utcTree[0].months[0].days[0].day, 14);
});

test('only real IANA zones are accepted', () => {
  for (const good of ['UTC', 'Asia/Shanghai', 'Asia/Taipei', 'Europe/London', 'America/New_York']) {
    assert.ok(isValidTimezone(good), good);
  }
  for (const bad of ['', '+08:00', 'Not/AZone', 'Asia/Shanghaux', 8, null, undefined]) {
    assert.equal(isValidTimezone(bad), false, String(bad));
  }
});
