-- Per-account UI language override; NULL follows the site language.
ALTER TABLE authorized_user ADD COLUMN pref_language TEXT
  CHECK (pref_language IS NULL OR pref_language IN
    ('zh-Hans', 'zh-Hant', 'ja', 'ko', 'en', 'es'));
