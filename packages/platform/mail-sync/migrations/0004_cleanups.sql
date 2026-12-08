-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE mail_sync.cleanups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('gmail', 'outlook', 'imap')),
  address text NOT NULL,
  watch_id text,
  sealed_id uuid,
  sealed_account_id uuid,
  sealed_sub_account_id uuid,
  sealed_purpose text,
  sealed bytea,
  key_id uuid,
  key_wraps jsonb,
  attempts integer NOT NULL DEFAULT 0,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((sealed IS NULL) = (sealed_id IS NULL) AND (sealed IS NULL) = (key_wraps IS NULL))
);
CREATE INDEX cleanups_due ON mail_sync.cleanups (next_try_at);
ALTER TABLE mail_sync.cleanups ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_sync.cleanups FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON mail_sync.cleanups TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON mail_sync.cleanups FROM PUBLIC;

CREATE FUNCTION mail_sync.record_cleanup(s mail_sync.sign_ins) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO mail_sync.cleanups (ref, provider, address, watch_id, sealed_id, sealed_account_id, sealed_sub_account_id, sealed_purpose, sealed, key_id, key_wraps)
  SELECT s.ref, s.provider, s.address, s.watch_id, t.id, t.account_id, t.sub_account_id, t.purpose, t.sealed, k.id, k.wraps
  FROM (SELECT 1) one
  LEFT JOIN secrets.secrets t ON s.provider <> 'imap' AND t.account_id = s.account_id AND t.id = s.refresh_token_id
  LEFT JOIN secrets.data_keys k ON k.account_id = t.account_id AND k.id = t.data_key_id;
END
$$;
REVOKE ALL ON FUNCTION mail_sync.record_cleanup(mail_sync.sign_ins) FROM PUBLIC;

CREATE FUNCTION mail_sync.sign_in_releasing() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM mail_sync.record_cleanup(OLD);
  NEW.refresh_token_id := NULL;
  NEW.login_secret_id := NULL;
  NEW.watch_id := NULL;
  NEW.watch_until := NULL;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION mail_sync.sign_in_releasing() FROM PUBLIC;
CREATE TRIGGER sign_ins_releasing BEFORE UPDATE OF status ON mail_sync.sign_ins FOR EACH ROW
  WHEN (OLD.status <> 'released' AND NEW.status = 'released') EXECUTE FUNCTION mail_sync.sign_in_releasing();

CREATE FUNCTION mail_sync.sign_in_released() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  DELETE FROM secrets.secrets WHERE account_id = OLD.account_id AND id IN (OLD.refresh_token_id, OLD.login_secret_id);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION mail_sync.sign_in_released() FROM PUBLIC;
CREATE TRIGGER sign_ins_released AFTER UPDATE OF status ON mail_sync.sign_ins FOR EACH ROW
  WHEN (OLD.status <> 'released' AND NEW.status = 'released') EXECUTE FUNCTION mail_sync.sign_in_released();

CREATE OR REPLACE FUNCTION mail_sync.sign_in_gone() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF OLD.status <> 'released' THEN
    PERFORM mail_sync.record_cleanup(OLD);
  END IF;
  DELETE FROM secrets.secrets WHERE account_id = OLD.account_id AND id IN (OLD.refresh_token_id, OLD.login_secret_id);
  RETURN OLD;
END
$$;
