-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP FUNCTION tenancy.public_token_add(text, text, timestamptz);

CREATE FUNCTION tenancy.public_token_add(p_kind text, p_token text DEFAULT NULL, p_expires_at timestamptz DEFAULT NULL, p_uuid boolean DEFAULT false)
  RETURNS text
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_sub uuid := tenancy.sub_account_id();
  v_token text := p_token;
  v_hash text;
BEGIN
  IF v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'a public token is given out inside a Sub-account''s tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_expires_at IS NOT NULL AND p_expires_at <= now() THEN
    RAISE EXCEPTION 'a public token''s expiry must be in the future' USING ERRCODE = 'check_violation';
  END IF;
  IF tenancy.principal_kind() = 'visitor' AND (p_expires_at IS NULL OR p_expires_at > now() + interval '30 days') THEN
    RAISE EXCEPTION 'a visitor may give out a public token only with an expiry at most 30 days away' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_token IS NULL THEN
    IF p_uuid THEN
      v_token := gen_random_uuid()::text;
    ELSE
      v_token := rtrim(translate(encode(decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/', '-_'), '=');
    END IF;
  ELSE
    IF length(v_token) < 22 OR length(v_token) > 512 THEN
      RAISE EXCEPTION 'a public token is 22 to 512 characters' USING ERRCODE = 'check_violation';
    END IF;
    IF tenancy.public_token_bits(v_token) < 64 THEN
      RAISE EXCEPTION 'a public token must be unguessable, and this one could be guessed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  v_hash := tenancy.public_token_sha256(v_token);
  IF EXISTS (SELECT 1 FROM tenancy.public_tokens t WHERE t.kind = p_kind AND t.token_sha256 = v_hash
             AND (t.sub_account_id <> v_sub OR t.account_id <> v_account)) THEN
    RAISE EXCEPTION 'this public token belongs to another Sub-account' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO tenancy.public_tokens AS t (sub_account_id, account_id, kind, token_sha256, expires_at)
    VALUES (v_sub, v_account, p_kind, v_hash, p_expires_at)
    ON CONFLICT (sub_account_id, account_id, kind, token_sha256) DO UPDATE
      SET expires_at = least(coalesce(t.expires_at, EXCLUDED.expires_at), EXCLUDED.expires_at)
      WHERE EXCLUDED.expires_at IS NOT NULL;
  RETURN v_token;
END
$$;
REVOKE ALL ON FUNCTION tenancy.public_token_add(text, text, timestamptz, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.public_token_add(text, text, timestamptz, boolean) TO mados_app;
