-- Per-account theme/timezone overrides; NULL follows the site setting.
ALTER TABLE authorized_user ADD COLUMN pref_theme TEXT
  CHECK (pref_theme IS NULL OR pref_theme IN ('system', 'light', 'dark'));
ALTER TABLE authorized_user ADD COLUMN pref_timezone TEXT;
