-- Tsutae — migration 0002_nickname_role
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply tsutae-db --remote
--
-- Adds the display nickname and the account role. Roles drive the seal shown
-- next to the nickname: admin = gold, sponsor = blue, user = none.
-- The account bound during initialization is the administrator, so every
-- pre-existing row becomes 'admin'; rows created later default to 'user'.

ALTER TABLE authorized_user ADD COLUMN nickname TEXT;
ALTER TABLE authorized_user
  ADD COLUMN role TEXT NOT NULL DEFAULT 'user'
  CHECK (role IN ('admin', 'sponsor', 'user'));

UPDATE authorized_user SET role = 'admin';

-- The product was renamed from InfoToday to Tsutae; a site title that still
-- holds the old default follows the rename (a custom title is left alone).
UPDATE system_config SET value = 'Tsutae'
 WHERE key = 'site_name' AND value = 'InfoToday';
