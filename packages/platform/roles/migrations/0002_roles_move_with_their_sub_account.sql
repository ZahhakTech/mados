-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION permissions.roles_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.id, NEW.sub_account_id) IS DISTINCT FROM (OLD.id, OLD.sub_account_id)
     OR (NEW.account_id IS DISTINCT FROM OLD.account_id
         AND NOT (OLD.sub_account_id IS NOT NULL AND tenancy.moving_sub_account(OLD.sub_account_id))) THEN
    RAISE EXCEPTION 'a Role''s Account, Sub-account and id never change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM permissions.holders(OLD.account_id, OLD.id)) THEN
    RAISE EXCEPTION 'Role % is held by a User, so it cannot be deleted', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.rights, NEW.only_assigned, NEW.hidden_fields, NEW.deleted_at)
     IS DISTINCT FROM (OLD.rights, OLD.only_assigned, OLD.hidden_fields, OLD.deleted_at) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
