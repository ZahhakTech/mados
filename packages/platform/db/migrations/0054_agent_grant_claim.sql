-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.claim_grant(p_grant text, p_tools text[]) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_claim text;
  v_now text := coalesce(current_setting('tenancy.grant', true), '');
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
    ELSE (SELECT coalesce(jsonb_agg(DISTINCT x ORDER BY x), '[]'::jsonb) FROM unnest(p_tools) x) END)::text;
  IF v_now <> '' THEN
    IF coalesce(current_setting('tenancy.grant_seal', true), '') IS DISTINCT FROM tenancy.seal(ARRAY['grant', v_now]) THEN
      RAISE EXCEPTION 'the Grant of this transaction was set outside tenancy.claim_grant' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_now = v_claim THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'this transaction already claimed another Grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('tenancy.grant', v_claim, true);
  PERFORM set_config('tenancy.grant_seal', tenancy.seal(ARRAY['grant', v_claim]), true);
END
$$;
REVOKE ALL ON FUNCTION tenancy.claim_grant(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.claim_grant(text, text[]) TO mados_app;

CREATE FUNCTION tenancy.claimed_grant(OUT id text, OUT tools text[]) RETURNS SETOF record
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_claim text := coalesce(current_setting('tenancy.grant', true), '');
  v jsonb;
BEGIN
  IF v_claim = '' OR t.account_id IS NULL THEN
    RETURN;
  END IF;
  IF coalesce(current_setting('tenancy.grant_seal', true), '') IS DISTINCT FROM tenancy.seal(ARRAY['grant', v_claim]) THEN
    RAISE EXCEPTION 'the Grant of this transaction was set outside tenancy.claim_grant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  v := v_claim::jsonb;
  IF v ->> 'id' IS DISTINCT FROM t.principal_id THEN
    RETURN;
  END IF;
  id := v ->> 'id';
  tools := CASE WHEN jsonb_typeof(v -> 'tools') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v -> 'tools')) END;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION tenancy.claimed_grant() FROM PUBLIC;
