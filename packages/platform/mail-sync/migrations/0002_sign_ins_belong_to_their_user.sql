-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE mail_sync.sign_ins ADD COLUMN user_id uuid;
DO $$
BEGIN
  IF to_regclass('public.email_mailboxes') IS NOT NULL THEN
    UPDATE mail_sync.sign_ins s SET user_id = mb.owner_id
      FROM public.email_mailboxes mb
      WHERE mb.sub_account_id = s.sub_account_id AND mb.account_id = s.account_id AND mb.credential_ref = s.ref;
  END IF;
  DELETE FROM secrets.secrets t USING mail_sync.sign_ins s
    WHERE s.user_id IS NULL AND t.account_id = s.account_id AND t.id = s.refresh_token_id;
  DELETE FROM mail_sync.sends d USING mail_sync.sign_ins s WHERE s.user_id IS NULL AND d.sign_in = s.ref;
  UPDATE mail_sync.sign_ins SET refresh_token_id = NULL WHERE user_id IS NULL;
  DELETE FROM mail_sync.sign_ins WHERE user_id IS NULL;
END
$$;
ALTER TABLE mail_sync.sign_ins ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE mail_sync.sign_ins ADD CONSTRAINT sign_ins_user FOREIGN KEY (account_id, user_id) REFERENCES public.users (account_id, id);

CREATE FUNCTION mail_sync.sign_in_gone() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF OLD.refresh_token_id IS NOT NULL THEN
    DELETE FROM secrets.secrets WHERE account_id = OLD.account_id AND id = OLD.refresh_token_id;
  END IF;
  RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION mail_sync.sign_in_gone() FROM PUBLIC;
CREATE TRIGGER sign_ins_token_goes_too AFTER DELETE ON mail_sync.sign_ins FOR EACH ROW EXECUTE FUNCTION mail_sync.sign_in_gone();
