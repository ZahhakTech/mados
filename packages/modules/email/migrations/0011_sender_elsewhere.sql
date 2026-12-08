-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.email_sender_elsewhere(p_address text) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.sub_account_id IS NULL OR NOT permissions.caller_may('conversations', 'send') THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.email_senders s
    WHERE s.account_id = t.account_id AND s.sub_account_id <> t.sub_account_id AND s.address = p_address AND s.deleted_at IS NULL
  );
END
$$;
REVOKE ALL ON FUNCTION public.email_sender_elsewhere(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_sender_elsewhere(text) TO mados_app;
