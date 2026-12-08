-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_removed_user_sessions_end() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO recovery.session_ends AS e (account_id, user_id) VALUES (NEW.account_id, NEW.id)
  ON CONFLICT (account_id, user_id) DO UPDATE SET asked_at = now(), ended_at = NULL, attempts = 0, last_error = NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.platform_removed_user_sessions_end() FROM PUBLIC;

CREATE TRIGGER platform_removed_user_sessions_end
  AFTER UPDATE OF deactivated_at ON public.users
  FOR EACH ROW
  WHEN (OLD.deactivated_at IS NULL AND NEW.deactivated_at IS NOT NULL)
  EXECUTE FUNCTION public.platform_removed_user_sessions_end();
