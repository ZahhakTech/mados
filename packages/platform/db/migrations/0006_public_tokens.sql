-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tenancy.public_tokens (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$' AND length(kind) <= 64),
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, kind, token_sha256),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX public_tokens_one_place ON tenancy.public_tokens (kind, token_sha256);

ALTER TABLE tenancy.public_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.public_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.public_tokens TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.public_tokens FROM PUBLIC;

CREATE FUNCTION tenancy.public_token_sha256(p_token text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT encode(sha256(convert_to(p_token, 'UTF8')), 'hex') $$;
REVOKE ALL ON FUNCTION tenancy.public_token_sha256(text) FROM PUBLIC;

CREATE FUNCTION tenancy.public_token_add(p_kind text, p_token text)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_sub uuid := tenancy.sub_account_id();
  v_hash text;
BEGIN
  IF v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'a public token is given out inside a Sub-account''s tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_token IS NULL OR length(p_token) < 16 OR length(p_token) > 512 THEN
    RAISE EXCEPTION 'a public token is 16 to 512 characters' USING ERRCODE = 'check_violation';
  END IF;
  v_hash := tenancy.public_token_sha256(p_token);
  IF EXISTS (SELECT 1 FROM tenancy.public_tokens t WHERE t.kind = p_kind AND t.token_sha256 = v_hash
             AND (t.sub_account_id <> v_sub OR t.account_id <> v_account)) THEN
    RAISE EXCEPTION 'this public token belongs to another Sub-account' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO tenancy.public_tokens (sub_account_id, account_id, kind, token_sha256)
    VALUES (v_sub, v_account, p_kind, v_hash)
    ON CONFLICT DO NOTHING;
END
$$;
REVOKE ALL ON FUNCTION tenancy.public_token_add(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.public_token_add(text, text) TO mados_app;

CREATE FUNCTION tenancy.public_token_remove(p_kind text, p_token text)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
  v_sub uuid := tenancy.sub_account_id();
BEGIN
  IF v_account IS NULL OR v_sub IS NULL THEN
    RAISE EXCEPTION 'a public token is taken back inside a Sub-account''s tenant transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF tenancy.principal_kind() = 'visitor' THEN
    RAISE EXCEPTION 'a visitor may not take back a public token' USING ERRCODE = 'insufficient_privilege';
  END IF;
  DELETE FROM tenancy.public_tokens t
    WHERE t.sub_account_id = v_sub AND t.account_id = v_account AND t.kind = p_kind
      AND t.token_sha256 = tenancy.public_token_sha256(p_token);
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION tenancy.public_token_remove(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.public_token_remove(text, text) TO mados_app;

CREATE FUNCTION tenancy.visitor_scope(p_account_id uuid, p_brand_id uuid, p_kind text, p_token text)
  RETURNS uuid
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT t.sub_account_id FROM tenancy.public_tokens t
    JOIN public.sub_accounts s ON s.id = t.sub_account_id AND s.account_id = t.account_id
    WHERE t.account_id = p_account_id AND s.brand_id = p_brand_id
      AND t.kind = p_kind AND t.token_sha256 = tenancy.public_token_sha256(p_token)
  $$;
REVOKE ALL ON FUNCTION tenancy.visitor_scope(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.visitor_scope(uuid, uuid, text, text) TO mados_app;
