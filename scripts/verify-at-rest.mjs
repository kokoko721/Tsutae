#!/usr/bin/env node
/**
 * Verify what the Worker actually left on disk, using the local miniflare state
 * produced by `wrangler dev --local` (i.e. by `npm run e2e`).
 *
 * Why this exists instead of a `wrangler d1 execute` call inside the e2e run:
 *  - `wrangler d1 execute --local` boots a SECOND miniflare instance, so it does
 *    not observe the state held by the running dev server;
 *  - opening a WAL-mode database read-only skips WAL recovery and returns a
 *    stale snapshot. So the database files are copied (main db + -wal + -shm)
 *    into a temp directory and the copy is opened read-write.
 *
 * Usage:
 *   node scripts/verify-at-rest.mjs [--secret <the-totp-secret>] [--state <dir>]
 *
 * It is read-only with respect to the real state directory: nothing there is
 * modified.
 */

import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { argv } from 'node:process';

const args = argv.slice(2);
function flag(name) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const STATE = resolve(flag('state') || '.wrangler/state/v3');
const EXPECTED_SECRET_ARG = flag('secret');
/** One or more cleartext secrets that must not be discoverable anywhere at rest. */
const EXPECTED_SECRETS = (EXPECTED_SECRET_ARG || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

let passed = 0;
let failed = 0;
const failures = [];

function check(ok, label, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed += 1;
    failures.push(label);
    console.log(`  \x1b[31mFAIL\x1b[0m ${label}${detail ? `  ${String(detail).slice(0, 160)}` : ''}`);
  }
}

/**
 * Copy a miniflare sqlite dataset and open the copy.
 *
 * Only the main database and its -wal sidecar are copied. The -shm file is a
 * WAL index belonging to the original directory's shared-memory session; if it
 * is present SQLite trusts it instead of scanning the WAL and happily returns a
 * stale snapshot. Copying db + -wal (and opening it read-write) forces a real
 * WAL recovery, so the state written by the running Worker becomes visible.
 */
function openCopy(dir, mainFile) {
  const scratch = mkdtempSync(join(tmpdir(), 'infotoday-verify-'));
  const staged = join(scratch, mainFile.split('/').pop());
  cpSync(mainFile, staged);
  for (const suffix of ['-wal']) {
    if (existsSync(mainFile + suffix)) cpSync(mainFile + suffix, staged + suffix);
  }
  return { db: new DatabaseSync(staged), scratch };
}

function findSqlite(kind, skipMetadata = true) {
  const root = join(STATE, kind);
  if (!existsSync(root)) return [];
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = join(root, entry.name);
    for (const f of readdirSync(sub)) {
      if (!f.endsWith('.sqlite')) continue;
      if (skipMetadata && f === 'metadata.sqlite') continue;
      if (statSync(join(sub, f)).size === 0) continue;
      out.push(join(sub, f));
    }
  }
  return out;
}

console.log('\n\x1b[1m== InfoToday: state at rest (D1 + R2 on disk)\x1b[0m');

if (!existsSync(STATE)) {
  console.error(`no local state at ${STATE}. Run: python3 tests/e2e.py --mode none`);
  process.exit(1);
}

// ---------------------------------------------------------------- D1
const d1Files = findSqlite('d1');
if (d1Files.length === 0) {
  check(false, 'found a local D1 database file');
} else {
  const { db, scratch } = openCopy('d1', d1Files[0]);
  try {
    const q = (sql) => db.prepare(sql).all();

    const status = q("SELECT value FROM system_config WHERE key='setup_status'");
    check(status[0]?.value === 'INITIALIZED', 'initialization flag lives in D1', JSON.stringify(status));

    const users = q('SELECT id, github_id, username FROM authorized_user');
    check(users.length === 1, 'exactly one authorized GitHub account', `rows=${users.length}`);
    check(
      users.length === 0 || /^\d+$/.test(String(users[0].github_id)),
      'identity is stored as the numeric GitHub id',
      String(users[0]?.github_id)
    );

    const sec = q('SELECT encrypted_totp_secret, totp_verified, last_used_totp_step FROM security_config WHERE id=1');
    check(sec.length === 1, 'security_config holds exactly one row');
    const stored = String(sec[0]?.encrypted_totp_secret ?? '');
    check(stored.startsWith('v1:'), 'TOTP secret stored as an AES-256-GCM v1 envelope', stored.slice(0, 12));
    check(stored.length > 40, 'envelope is non-trivial', `len=${stored.length}`);
    // a raw Base32 secret would be 52 chars of [A-Z2-7]; ciphertext never is
    check(!/^[A-Z2-7]+$/.test(stored), 'stored value is not raw Base32 plaintext');
    check(sec[0]?.totp_verified === 1, 'wizard recorded TOTP as verified');
    check(Number.isInteger(sec[0]?.last_used_totp_step), 'anti-replay watermark advanced', String(sec[0]?.last_used_totp_step));

    const allConfig = q('SELECT key, value FROM system_config');
    const allSessions = q('SELECT id FROM sessions');
    for (const [index, secret] of EXPECTED_SECRETS.entries()) {
      const tag = EXPECTED_SECRETS.length > 1 ? ` #${index + 1}` : '';
      check(!stored.includes(secret), `cleartext secret${tag} absent from security_config`);
      check(
        !allConfig.some((r) => String(r.value).includes(secret)),
        `cleartext secret${tag} absent from system_config`
      );
      check(
        !allSessions.some((r) => String(r.id).includes(secret)),
        `cleartext secret${tag} absent from session rows`
      );
    }

    // nothing anywhere in D1 may contain the secret in plaintext
    const articles = q('SELECT object_key FROM articles');
    check(articles.length >= 1, 'article index rows were written', `rows=${articles.length}`);
    check(
      articles.every((a) => /^articles\/\d{4}\/\d{2}\/\d{2}\/\d{6}-[a-z0-9]{5}\.md$/.test(a.object_key)),
      'object_key follows articles/YYYY/MM/DD/HHMMSS-slug.md',
      String(articles[0]?.object_key)
    );

    const sessions = q('SELECT id FROM sessions');
    check(
      sessions.every((s) => /^[0-9a-f]{64}$/.test(String(s.id))),
      'session ids are SHA-256 hex, never raw cookie tokens',
      String(sessions[0]?.id)
    );

    const setupLeft = q('SELECT COUNT(*) AS n FROM setup_sessions')[0].n;
    check(setupLeft === 0, 'all wizard sessions were destroyed at completion', `left=${setupLeft}`);

    const oauthLeft = q('SELECT COUNT(*) AS n FROM oauth_states')[0].n;
    check(typeof oauthLeft === 'number', 'oauth_states table is present and queryable');
  } finally {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- R2
const r2Files = findSqlite('r2');
if (r2Files.length === 0) {
  check(false, 'found a local R2 bucket database file');
} else {
  const { db, scratch } = openCopy('r2', r2Files[0]);
  try {
    const rows = db.prepare('SELECT key, http_metadata, size FROM _mf_objects').all();
    check(rows.length >= 1, 'R2 holds uploaded objects', `count=${rows.length}`);
    check(
      rows.every((r) => String(r.key).startsWith('articles/')),
      'every object sits under articles/',
      rows.map((r) => r.key).join(',').slice(0, 120)
    );
    check(rows.every((r) => String(r.key).endsWith('.md')), 'objects are raw Markdown files only');
    check(
      rows.every((r) => !/\.html?$/i.test(String(r.key))),
      'no pre-rendered HTML is stored (spec 8)'
    );
    const meta = rows.map((r) => {
      try {
        return JSON.parse(r.http_metadata);
      } catch {
        return {};
      }
    });
    check(
      meta.every((m) => String(m.contentType || '').startsWith('text/markdown')),
      'objects carry a text/markdown content type',
      JSON.stringify(meta[0])
    );
    check(
      meta.every((m) => String(m.cacheControl || '').includes('no-store')),
      'objects are marked private/no-store',
      JSON.stringify(meta[0])
    );
    // blob payloads exist on disk and are non-empty
    const blobs = join(STATE, 'r2', 'infotoday-articles', 'blobs');
    if (existsSync(blobs)) {
      const files = readdirSync(blobs);
      check(files.length >= rows.length, 'blob payloads were written for each object', `${files.length} blobs / ${rows.length} rows`);
      check(
        files.every((f) => statSync(join(blobs, f)).size > 0),
        'no empty blobs'
      );
    } else {
      check(false, 'R2 blob directory exists', blobs);
    }
  } finally {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- KV
const kvRoot = join(STATE, 'kv');
if (existsSync(kvRoot)) {
  const dumps = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(json|txt)$/.test(e.name)) dumps.push(p);
    }
  };
  try {
    walk(kvRoot);
  } catch {
    /* layout varies by wrangler version */
  }
  if (dumps.length > 0 && EXPECTED_SECRETS.length > 0) {
    const { readFileSync } = await import('node:fs');
    const haystack = dumps.map((f) => {
      try {
        return readFileSync(f, 'utf8');
      } catch {
        return '';
      }
    });
    check(
      !haystack.some((h) => EXPECTED_SECRETS.some((sec) => h.includes(sec))),
      'the TOTP secret was never written to KV (spec: 不得将明文 Secret 存入普通 KV)'
    );
  } else {
    console.log('  \x1b[2mSKIP\x1b[0m KV dump inspection (no dumps found or --secret not given)');
  }
}

console.log(`\n  passed: ${passed}`);
console.log(`  failed: ${failed}`);
if (failed > 0) {
  console.log('  failing:');
  for (const f of failures) console.log(`    - ${f}`);
  process.exit(1);
}
console.log('  \x1b[32mall at-rest checks passed\x1b[0m\n');
