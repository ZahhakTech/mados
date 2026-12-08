-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION tenancy.records_keep_identity() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF (NEW.sub_account_id, NEW.kind, NEW.id, NEW.created_at) IS DISTINCT FROM (OLD.sub_account_id, OLD.kind, OLD.id, OLD.created_at)
     OR (NEW.account_id IS DISTINCT FROM OLD.account_id AND NOT tenancy.moving_sub_account(OLD.sub_account_id)) THEN
    RAISE EXCEPTION 'a Record''s Sub-account, Account, kind, id and the instant it was added never change'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
