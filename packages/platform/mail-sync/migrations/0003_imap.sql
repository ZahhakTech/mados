-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE mail_sync.sign_ins DROP CONSTRAINT sign_ins_provider_check;
ALTER TABLE mail_sync.sign_ins ADD CONSTRAINT sign_ins_provider_check CHECK (provider IN ('gmail', 'outlook', 'imap'));
ALTER TABLE mail_sync.sign_ins ADD COLUMN login_secret_id uuid;
ALTER TABLE mail_sync.sign_ins
  ADD CONSTRAINT sign_ins_login FOREIGN KEY (sub_account_id, account_id, login_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id);

CREATE OR REPLACE FUNCTION mail_sync.sign_in_gone() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF OLD.refresh_token_id IS NOT NULL THEN
    DELETE FROM secrets.secrets WHERE account_id = OLD.account_id AND id = OLD.refresh_token_id;
  END IF;
  IF OLD.login_secret_id IS NOT NULL THEN
    DELETE FROM secrets.secrets WHERE account_id = OLD.account_id AND id = OLD.login_secret_id;
  END IF;
  RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION mail_sync.sign_in_gone() FROM PUBLIC;
