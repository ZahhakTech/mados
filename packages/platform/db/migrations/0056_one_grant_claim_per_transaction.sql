-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNLOGGED TABLE tenancy.grant_claims (
  backend integer PRIMARY KEY,
  xact xid8 NOT NULL,
  claim jsonb NOT NULL
);
ALTER TABLE tenancy.grant_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.grant_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.grant_claims TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.grant_claims FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenancy.claim_grant(p_grant text, p_tools text[]) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_claim jsonb;
  v_had jsonb;
BEGIN
  IF t.account_id IS NULL OR t.principal_kind IS NULL OR t.principal_kind NOT IN ('connected-assistant', 'in-app-assistant', 'routine') THEN
    RAISE EXCEPTION 'only an agent''s own transaction claims its Grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_grant IS DISTINCT FROM t.principal_id THEN
    RAISE EXCEPTION 'an agent claims only its own Grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_tools IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(p_tools) x WHERE x IS NULL OR btrim(x) = '') THEN
    RAISE EXCEPTION 'a Grant''s tools are named' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_claim := jsonb_build_object('id', p_grant, 'tools', CASE WHEN p_tools IS NULL THEN to_jsonb('all'::text)
    ELSE (SELECT coalesce(jsonb_agg(DISTINCT x ORDER BY x), '[]'::jsonb) FROM unnest(p_tools) x) END);
  SELECT g.claim INTO v_had FROM tenancy.grant_claims g
   WHERE g.backend = pg_backend_pid() AND g.xact = pg_current_xact_id()
   FOR UPDATE;
  IF FOUND THEN
    IF v_had = v_claim THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'this transaction already claimed its Grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO tenancy.grant_claims AS g (backend, xact, claim) VALUES (pg_backend_pid(), pg_current_xact_id(), v_claim)
    ON CONFLICT (backend) DO UPDATE SET xact = EXCLUDED.xact, claim = EXCLUDED.claim;
END
$$;

CREATE OR REPLACE FUNCTION tenancy.claimed_grant(OUT id text, OUT tools text[]) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_xact xid8 := pg_current_xact_id_if_assigned();
  v jsonb;
BEGIN
  IF v_xact IS NULL OR t.account_id IS NULL THEN
    RETURN;
  END IF;
  SELECT g.claim INTO v FROM tenancy.grant_claims g WHERE g.backend = pg_backend_pid() AND g.xact = v_xact;
  IF NOT FOUND OR v ->> 'id' IS DISTINCT FROM t.principal_id THEN
    RETURN;
  END IF;
  id := v ->> 'id';
  tools := CASE WHEN jsonb_typeof(v -> 'tools') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v -> 'tools')) END;
  RETURN NEXT;
END
$$;
