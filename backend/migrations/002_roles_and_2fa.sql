-- ============================================================
-- 002: profiles / roles, two-step verification, QR login upgrade
-- Run ONCE in the Render Postgres console. Safe to run twice.
-- Run it BEFORE deploying the new backend files.
-- ============================================================

-- ---------- people ----------
ALTER TABLE admins
  ADD COLUMN IF NOT EXISTS full_name            VARCHAR(100),
  ADD COLUMN IF NOT EXISTS phone                VARCHAR(20),          -- stored as +2547XXXXXXXX
  ADD COLUMN IF NOT EXISTS staff_id             VARCHAR(20),          -- e.g. QT-001
  ADD COLUMN IF NOT EXISTS role                 VARCHAR(20) NOT NULL DEFAULT 'viewer',
  ADD COLUMN IF NOT EXISTS is_active            BOOLEAN     NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN     NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS token_version        INTEGER     NOT NULL DEFAULT 0,   -- +1 signs the person out everywhere
  ADD COLUMN IF NOT EXISTS failed_logins        INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_login_at        TIMESTAMPTZ,
  -- two-step verification (authenticator app)
  ADD COLUMN IF NOT EXISTS totp_secret          TEXT,                 -- stored ENCRYPTED, never in plain text
  ADD COLUMN IF NOT EXISTS totp_enabled         BOOLEAN     NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS totp_last_step       BIGINT,               -- stops a code being used twice
  ADD COLUMN IF NOT EXISTS backup_codes         JSONB       NOT NULL DEFAULT '[]'::jsonb;   -- hashes only

-- Whoever exists today becomes the owner (the lowest id). Nothing happens if an owner already exists.
UPDATE admins
   SET role = 'owner'
 WHERE id = (SELECT MIN(id) FROM admins)
   AND NOT EXISTS (SELECT 1 FROM admins WHERE role = 'owner');

-- Only these four roles are allowed
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admins_role_check') THEN
    ALTER TABLE admins ADD CONSTRAINT admins_role_check
      CHECK (role IN ('owner', 'admin', 'staff', 'viewer'));
  END IF;
END $$;

-- One person per e-mail, phone number and staff ID (blank values are allowed)
CREATE UNIQUE INDEX IF NOT EXISTS admins_email_lower_uidx ON admins (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS admins_phone_uidx       ON admins (phone)             WHERE phone    IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS admins_staff_id_uidx    ON admins (UPPER(staff_id))   WHERE staff_id IS NOT NULL;

-- ---------- QR login ----------
-- The phone now approves while signed in, and types the 4-digit number shown on the laptop.
ALTER TABLE login_sessions
  ADD COLUMN IF NOT EXISTS match_code   VARCHAR(8),
  ADD COLUMN IF NOT EXISTS requester_ua TEXT,
  ADD COLUMN IF NOT EXISTS requester_ip VARCHAR(64);

-- The old 6-digit PIN is no longer used. It is left in place for now; once everything
-- works you can remove it with:  ALTER TABLE admins DROP COLUMN login_pin;
