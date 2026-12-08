-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION permissions.keep_an_owner() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM 1 FROM public.accounts WHERE id = OLD.account_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.account_user_roles r
    JOIN public.users u ON u.account_id = r.account_id AND u.id = r.user_id
    WHERE r.account_id = OLD.account_id AND r.built_in = 'owner' AND u.deactivated_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Account % must keep at least one Owner', OLD.account_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION permissions.keep_an_owner() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER account_user_roles_keep_an_owner AFTER UPDATE OR DELETE ON account_user_roles
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.built_in = 'owner')
  EXECUTE FUNCTION permissions.keep_an_owner();
