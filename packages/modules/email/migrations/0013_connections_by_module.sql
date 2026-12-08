-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.email_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_may('email', 'manage-settings') OR permissions.caller_may('conversations', 'send')) THEN
    RAISE EXCEPTION 'only a caller whose Role may manage email domains, or send email through the neutral domain adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id);
END
$$;
REVOKE ALL ON FUNCTION public.email_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE FUNCTION public.email_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (CASE WHEN p_secret_id IS NULL THEN permissions.caller_may('email', 'manage-settings') OR permissions.caller_may('conversations', 'send') ELSE permissions.caller_may('email', 'manage-settings') OR permissions.caller_may('conversations', 'send') END) THEN
    RAISE EXCEPTION 'only a caller whose Role may manage email domains, or send email through the neutral domain changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id);
END
$$;
REVOKE ALL ON FUNCTION public.email_connection_change(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_connection_change(uuid, uuid) TO mados_app;

CREATE FUNCTION public.email_mailbox_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (permissions.caller_user() IS NOT NULL AND permissions.caller_may('conversations', 'send')) THEN
    RAISE EXCEPTION 'only a User whose Role may send, for their own mailbox adds this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id);
END
$$;
REVOKE ALL ON FUNCTION public.email_mailbox_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_mailbox_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE FUNCTION public.email_mailbox_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT (CASE WHEN p_secret_id IS NULL THEN permissions.caller_user() IS NOT NULL AND permissions.caller_may('conversations', 'send') ELSE permissions.caller_user() IS NOT NULL AND permissions.caller_may('conversations', 'send') END) THEN
    RAISE EXCEPTION 'only a User whose Role may send, for their own mailbox changes this connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id);
END
$$;
REVOKE ALL ON FUNCTION public.email_mailbox_connection_change(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_mailbox_connection_change(uuid, uuid) TO mados_app;
