-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.reach_moved_sub_account() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v text[] := tenancy.verified();
  v_ids uuid[];
BEGIN
  IF v IS NULL OR v[2] <> '' OR coalesce(current_setting('tenancy.outer', true), '') <> ''
     OR NEW.account_id::text IS DISTINCT FROM v[1] OR OLD.account_id IS NOT DISTINCT FROM NEW.account_id THEN
    RETURN NULL;
  END IF;
  v_ids := coalesce(nullif(v[3], '')::uuid[], '{}'::uuid[]);
  IF NEW.id = ANY (v_ids) THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('tenancy.sub_account_ids', (v_ids || NEW.id)::text, true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION tenancy.reach_moved_sub_account() FROM PUBLIC;

CREATE TRIGGER sub_accounts_reach_moved AFTER UPDATE OF account_id ON public.sub_accounts
  FOR EACH ROW EXECUTE FUNCTION tenancy.reach_moved_sub_account();
