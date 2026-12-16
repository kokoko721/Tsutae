-- Tsutae — migration 0006_user_levels
-- Cloudflare D1 (SQLite). Apply with:
--   wrangler d1 migrations apply tsutae-db --remote
--
-- Custom user levels （用户层级）: the administrator creates levels with a
-- name and a seal colour (green/blue/red/pink) and assigns them to accounts
-- in user management. Registration always starts as an ordinary user (no
-- level, no seal). The administrator level stays built in (gold seal, real
-- permissions, role='admin'); custom levels are identity badges.
-- The old fixed 'sponsor' role becomes a blue level named 赞助用户.

CREATE TABLE IF NOT EXISTS user_levels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  color      TEXT    NOT NULL CHECK (color IN ('green', 'blue', 'red', 'pink')),
  created_at INTEGER NOT NULL
);

ALTER TABLE authorized_user ADD COLUMN level_id INTEGER REFERENCES user_levels (id);

INSERT INTO user_levels (name, color, created_at)
SELECT '赞助用户', 'blue', CAST(strftime('%s', 'now') AS INTEGER)
WHERE EXISTS (SELECT 1 FROM authorized_user WHERE role = 'sponsor');

UPDATE authorized_user
   SET level_id = (SELECT id FROM user_levels WHERE name = '赞助用户' ORDER BY id LIMIT 1),
       role = 'user'
 WHERE role = 'sponsor';
