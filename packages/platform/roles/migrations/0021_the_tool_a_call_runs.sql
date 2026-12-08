-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNLOGGED TABLE tenancy.call_claims (
  backend integer NOT NULL,
  xact xid8 NOT NULL,
  place text NOT NULL,
  tool text NOT NULL,
  PRIMARY KEY (backend, xact, place, tool)
);
ALTER TABLE tenancy.call_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.call_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.call_claims TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.call_claims FROM PUBLIC;

CREATE FUNCTION tenancy.claim_call(p_tool text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
BEGIN
  IF t.account_id IS NULL OR t.principal_id IS NULL OR current_setting('transaction_read_only') = 'on' THEN
    RETURN false;
  END IF;
  IF NOT permissions.caller_may_tool(p_tool) THEN
    RETURN false;
  END IF;
  DELETE FROM tenancy.call_claims c WHERE c.backend = pg_backend_pid() AND c.xact <> pg_current_xact_id();
  INSERT INTO tenancy.call_claims (backend, xact, place, tool)
  VALUES (pg_backend_pid(), pg_current_xact_id(), tenancy.claim_place(t), p_tool)
  ON CONFLICT DO NOTHING;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION tenancy.claim_call(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.claim_call(text) TO mados_app;

CREATE FUNCTION permissions.caller_runs_tool_of(p_module text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_xact xid8;
BEGIN
  v_xact := pg_current_xact_id_if_assigned();
  IF v_xact IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM tenancy.call_claims c
      JOIN public.tool_rights r ON r.tool = c.tool AND r.own AND r.module = p_module
     WHERE c.backend = pg_backend_pid() AND c.xact = v_xact AND c.place = tenancy.claim_place(tenancy.current()));
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_runs_tool_of(text) FROM PUBLIC;
