-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE UNLOGGED TABLE tenancy.included_claims (
  backend integer NOT NULL,
  xact xid8 NOT NULL,
  place text NOT NULL,
  tool text NOT NULL,
  PRIMARY KEY (backend, xact, place, tool)
);
ALTER TABLE tenancy.included_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.included_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tenancy.included_claims TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tenancy.included_claims FROM PUBLIC;

CREATE FUNCTION tenancy.claim_place(t tenancy.tenant) RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT concat_ws('/', t.account_id::text, coalesce(t.sub_account_id::text, ''), t.principal_kind, t.principal_id, coalesce(t.on_behalf_of, '')) $$;
REVOKE ALL ON FUNCTION tenancy.claim_place(tenancy.tenant) FROM PUBLIC;

ALTER FUNCTION permissions.caller_may(text, text) RENAME TO caller_role_may;

CREATE FUNCTION permissions.caller_grant_names(p_tool text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_tools text[];
BEGIN
  IF t.principal_kind IN ('connected-assistant', 'in-app-assistant', 'routine') THEN
    SELECT g.tools INTO v_tools FROM tenancy.claimed_grant() g;
    RETURN FOUND AND (v_tools IS NULL OR p_tool = ANY (v_tools));
  END IF;
  IF t.principal_kind IN ('workflow', 'workflow-ai-step') AND t.principal_id !~* '^client-plan:' THEN
    SELECT w.tools INTO v_tools FROM permissions.workflow_role() w;
    RETURN FOUND AND (v_tools IS NULL OR p_tool = ANY (v_tools));
  END IF;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_grant_names(text) FROM PUBLIC;

CREATE FUNCTION tenancy.claim_included(p_tool text) RETURNS boolean
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_module text;
  v_action text;
BEGIN
  IF t.account_id IS NULL OR t.principal_id IS NULL OR current_setting('transaction_read_only') = 'on' THEN
    RETURN false;
  END IF;
  SELECT r.module, r.action INTO v_module, v_action FROM public.tool_rights r WHERE r.tool = p_tool AND r.own;
  IF NOT FOUND OR NOT permissions.caller_role_may(v_module, v_action) OR NOT permissions.caller_grant_names(p_tool) THEN
    RETURN false;
  END IF;
  DELETE FROM tenancy.included_claims c WHERE c.backend = pg_backend_pid() AND c.xact <> pg_current_xact_id();
  INSERT INTO tenancy.included_claims (backend, xact, place, tool)
  VALUES (pg_backend_pid(), pg_current_xact_id(), tenancy.claim_place(t), p_tool)
  ON CONFLICT DO NOTHING;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION tenancy.claim_included(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.claim_included(text) TO mados_app;

CREATE FUNCTION permissions.caller_may(p_module text, p_action text) RETURNS boolean
  LANGUAGE plpgsql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_xact xid8;
BEGIN
  IF permissions.caller_role_may(p_module, p_action) THEN
    RETURN true;
  END IF;
  v_xact := pg_current_xact_id_if_assigned();
  IF v_xact IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM tenancy.included_claims c
      JOIN public.tool_rights r ON r.tool = c.tool AND r.module = p_module AND r.action = p_action
     WHERE c.backend = pg_backend_pid() AND c.xact = v_xact AND c.place = tenancy.claim_place(tenancy.current()));
END
$$;
REVOKE ALL ON FUNCTION permissions.caller_may(text, text) FROM PUBLIC;
