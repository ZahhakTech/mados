-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_operator_access_decide(p_id uuid, p_status text)
  RETURNS SETOF public.platform_objects
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v public.platform_objects;
  v_user uuid := permissions.caller_user();
  v_built text;
  v_subs uuid[];
  v_hours integer;
  v_state text;
  v_ends timestamptz;
BEGIN
  IF t.account_id IS NULL OR p_id IS NULL OR p_status IS NULL OR p_status NOT IN ('approved', 'declined', 'revoked') THEN
    RAISE EXCEPTION 'an Operator''s access is approved, declined or revoked inside a tenant transaction, by its id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.principal_kind IS DISTINCT FROM 'user' OR t.on_behalf_of IS NOT NULL OR v_user IS NULL
     OR NOT permissions.caller_may('operator-access', 'manage-settings') THEN
    RAISE EXCEPTION 'only an Owner or Admin decides on Operator access' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NOT NULL THEN
    SELECT r.built_in INTO v_built FROM public.sub_account_user_roles r
     WHERE r.account_id = t.account_id AND r.sub_account_id = t.sub_account_id AND r.user_id = v_user;
  END IF;
  IF t.sub_account_id IS NULL OR NOT FOUND THEN
    SELECT r.built_in INTO v_built FROM public.account_user_roles r WHERE r.account_id = t.account_id AND r.user_id = v_user;
  END IF;
  IF v_built IS NULL OR v_built NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'only an Owner or Admin decides on Operator access' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v FROM public.platform_objects o
   WHERE o.account_id = t.account_id AND o.id = p_id AND o.kind = 'operator-access' AND o.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND OR (v.sub_account_id IS NOT NULL AND v.sub_account_id IS DISTINCT FROM t.sub_account_id AND t.sub_account_id IS NOT NULL)
     OR jsonb_typeof(v.data -> 'subAccountIds') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'there is no Operator access request %', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT coalesce(array_agg(s::uuid), '{}') INTO v_subs FROM jsonb_array_elements_text(v.data -> 'subAccountIds') s;
  IF cardinality(v_subs) = 0 OR NOT (v_subs <@ tenancy.sub_account_ids()) THEN
    RAISE EXCEPTION 'there is no Operator access request %', p_id USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_hours := least(greatest(coalesce(CASE WHEN jsonb_typeof(v.data -> 'hours') = 'number' THEN floor((v.data ->> 'hours')::numeric)::integer END, 1), 1), 72);
  v_state := v.data ->> 'status';
  IF v_state = 'waiting' AND v.created_at + make_interval(hours => v_hours) <= now() THEN
    v_state := 'expired';
  ELSIF v_state = 'approved' AND (SELECT a.expires_at <= now() FROM tenancy.operator_access a WHERE a.account_id = t.account_id AND a.id = p_id) THEN
    v_state := 'expired';
  END IF;

  IF v_state = p_status OR (p_status = 'revoked' AND v_state = 'declined') THEN
    RETURN NEXT v;
    RETURN;
  END IF;
  IF p_status IN ('approved', 'declined') AND v_state IS DISTINCT FROM 'waiting' THEN
    RAISE EXCEPTION 'This request is already %', coalesce(v_state, 'decided') USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status = 'approved' THEN
    v_ends := now() + make_interval(hours => v_hours);
    PERFORM tenancy.operator_access_put(p_id, v.data ->> 'operatorId', v_subs, v_ends, false);
    RETURN QUERY
      UPDATE public.platform_objects o
         SET data = o.data || jsonb_build_object('status', 'approved', 'expiresAt', to_char(v_ends AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
             version = o.version + 1, updated_at = now()
       WHERE o.account_id = t.account_id AND o.id = p_id
      RETURNING o.*;
    RETURN;
  END IF;
  IF p_status = 'revoked' THEN
    v_ends := coalesce((SELECT a.expires_at FROM tenancy.operator_access a WHERE a.account_id = t.account_id AND a.id = p_id), now() + interval '1 minute');
    PERFORM tenancy.operator_access_put(p_id, v.data ->> 'operatorId', v_subs, v_ends, true);
  END IF;
  RETURN QUERY
    UPDATE public.platform_objects o
       SET data = o.data || jsonb_build_object('status', p_status), version = o.version + 1, updated_at = now()
     WHERE o.account_id = t.account_id AND o.id = p_id
    RETURNING o.*;
END
$$;
REVOKE ALL ON FUNCTION public.platform_operator_access_decide(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_operator_access_decide(uuid, text) TO mados_app;
