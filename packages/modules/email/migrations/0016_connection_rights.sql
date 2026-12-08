-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE OR REPLACE FUNCTION public.email_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may('email', 'manage-settings') THEN
    RAISE EXCEPTION 'only a caller whose Role may manage email settings adds a sending connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'email');
END
$$;

CREATE OR REPLACE FUNCTION public.email_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NOT permissions.caller_may('email', 'manage-settings') THEN
    RAISE EXCEPTION 'only a caller whose Role may manage email settings changes a sending connection' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'email');
END
$$;

CREATE FUNCTION public.email_sending_connection_add(p_id uuid, p_provider text, p_ref text, p_secret_id uuid) RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF NOT (permissions.caller_may('email', 'manage-settings') OR permissions.caller_may('conversations', 'send')) THEN
    RAISE EXCEPTION 'only a caller whose Role may send, or manage email settings, sets up sending' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NULL OR p_ref IS DISTINCT FROM 'ses:' || t.sub_account_id::text THEN
    RAISE EXCEPTION 'the sending connection is the Sub-account''s own, named by it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_add(p_id, p_provider, p_ref, p_secret_id, 'email');
END
$$;
REVOKE ALL ON FUNCTION public.email_sending_connection_add(uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_sending_connection_add(uuid, text, text, uuid) TO mados_app;

CREATE OR REPLACE FUNCTION public.email_mailbox_connection_change(p_id uuid, p_secret_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user uuid := permissions.caller_user();
  v_owner uuid;
BEGIN
  SELECT s.user_id INTO v_owner
    FROM tenancy.provider_connections c JOIN mail_sync.sign_ins s ON s.ref = c.ref AND s.account_id = c.account_id
    WHERE c.account_id = tenancy.account_id() AND c.id = p_id;
  IF NOT (
    (v_user IS NOT NULL AND v_user = v_owner AND (p_secret_id IS NULL OR permissions.caller_may('conversations', 'send')))
    OR (p_secret_id IS NULL AND permissions.caller_may('email', 'manage-settings'))
  ) THEN
    RAISE EXCEPTION 'only the mailbox''s owner changes its connection; a caller whose Role may manage email settings may revoke it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN tenancy.provider_connection_change(p_id, p_secret_id, 'email.mailbox');
END
$$;
