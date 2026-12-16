-- The site owner is the administrator bound at setup and cannot be
-- demoted. Anyone promoted later is an authorized manager
-- (admin_granted = 1) and can be demoted again by an administrator.
ALTER TABLE authorized_user ADD COLUMN admin_granted INTEGER NOT NULL DEFAULT 0;
UPDATE authorized_user SET admin_granted = 1
 WHERE role = 'admin'
   AND id <> (SELECT MIN(id) FROM authorized_user WHERE role = 'admin');
