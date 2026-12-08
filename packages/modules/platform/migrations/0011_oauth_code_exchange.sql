-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_oauth_exchange(p_client_id text, p_secret_hash text, p_code_hash text, p_redirect_uri text, p_verifier text, p_credential_hash text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  d public.platform_objects;
  a public.platform_objects;
  v_auth jsonb;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS DISTINCT FROM 'visitor' OR t.principal_id !~ '^host:.+:[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'a code is exchanged at the token endpoint of a Brand''s host' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_credential_hash, '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'a credential is kept as its SHA-256' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO d FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.kind = 'developer-app' AND o.deleted_at IS NULL AND o.data ->> 'clientId' = p_client_id;
  IF NOT FOUND OR d.data ->> 'clientSecretHash' IS DISTINCT FROM p_secret_hash THEN
    RAISE EXCEPTION 'the client is not known, or its secret is wrong' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  SELECT * INTO a FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.kind = 'app' AND o.deleted_at IS NULL
     AND o.data ->> 'developerAppId' = d.id::text AND o.data -> 'authorization' ->> 'codeHash' = p_code_hash
   FOR UPDATE;
  IF FOUND THEN
    v_auth := a.data -> 'authorization';
  END IF;
  IF v_auth IS NULL OR a.data ->> 'status' IS DISTINCT FROM 'active' OR (v_auth ->> 'expiresAt')::timestamptz <= now()
     OR v_auth ->> 'redirectUri' IS DISTINCT FROM p_redirect_uri THEN
    RAISE EXCEPTION 'the code is not valid, was used or expired, or was given for another redirect address' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(v_auth -> 'challenge') = 'string' AND (
       p_verifier IS NULL
       OR translate(rtrim(encode(sha256(convert_to(p_verifier, 'UTF8')), 'base64'), '='), '+/', '-_') IS DISTINCT FROM v_auth ->> 'challenge') THEN
    RAISE EXCEPTION 'the code verifier does not match its challenge' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN NEXT a;
  RETURN QUERY
    UPDATE public.platform_objects o
       SET data = (o.data - 'authorization') || jsonb_build_object('credentialHash', p_credential_hash), version = o.version + 1, updated_at = now()
     WHERE o.account_id = t.account_id AND o.id = a.id
    RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_oauth_exchange(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_oauth_exchange(text, text, text, text, text, text) TO mados_app;
