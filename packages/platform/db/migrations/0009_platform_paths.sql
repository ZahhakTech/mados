-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION tenancy.enter_sub_account(p_sub_account_id uuid) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_settings text[] := tenancy.verified();
BEGIN
  IF v_settings IS NULL OR v_settings[2] <> '' OR p_sub_account_id IS NULL
     OR NOT (p_sub_account_id = ANY (tenancy.sub_account_ids())) THEN
    RETURN false;
  END IF;
  IF coalesce(current_setting('tenancy.outer', true), '') <> '' THEN
    RAISE EXCEPTION 'this transaction is already in a Sub-account for a nested call' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('tenancy.outer', array_to_json(v_settings)::text, true);
  PERFORM set_config('tenancy.outer_seal', tenancy.seal(v_settings || 'outer'::text), true);
  PERFORM set_config('tenancy.sub_account_id', p_sub_account_id::text, true);
  PERFORM set_config('tenancy.sub_account_ids', ARRAY[p_sub_account_id]::text, true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION tenancy.enter_sub_account(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.enter_sub_account(uuid) TO mados_app;

CREATE FUNCTION tenancy.leave_sub_account() RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_kept text := coalesce(current_setting('tenancy.outer', true), '');
  v_now text[] := tenancy.verified();
  v_outer text[];
BEGIN
  IF v_kept = '' THEN
    RETURN false;
  END IF;
  SELECT array_agg(x.value ORDER BY x.n) INTO v_outer FROM json_array_elements_text(v_kept::json) WITH ORDINALITY AS x(value, n);
  IF v_now IS NULL OR cardinality(v_outer) <> 6
     OR coalesce(current_setting('tenancy.outer_seal', true), '') IS DISTINCT FROM tenancy.seal(v_outer || 'outer'::text)
     OR v_now[1] <> v_outer[1] OR v_now[4] <> v_outer[4] OR v_now[5] <> v_outer[5] OR v_now[6] <> v_outer[6] THEN
    RAISE EXCEPTION 'the outer tenant of this transaction was set or changed outside tenancy.enter' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('tenancy.sub_account_id', v_outer[2], true);
  PERFORM set_config('tenancy.sub_account_ids', v_outer[3], true);
  PERFORM set_config('tenancy.outer', '', true);
  PERFORM set_config('tenancy.outer_seal', '', true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION tenancy.leave_sub_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.leave_sub_account() TO mados_app;

CREATE FUNCTION tenancy.enter(
  p_account_id uuid,
  p_sub_account_id uuid,
  p_principal_kind text,
  p_principal_id text,
  p_on_behalf_of text,
  p_brand_id uuid
) RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_scope uuid[] := tenancy.enter(p_account_id, p_sub_account_id, p_principal_kind, p_principal_id, p_on_behalf_of);
  v_user_text text := CASE WHEN p_principal_kind = 'user' THEN p_principal_id ELSE p_on_behalf_of END;
  v_reach text;
BEGIN
  IF p_brand_id IS NULL OR p_sub_account_id IS NOT NULL OR v_user_text IS NULL THEN
    RETURN v_scope;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.brands b WHERE b.id = p_brand_id AND b.account_id = p_account_id) THEN
    RAISE EXCEPTION 'Brand % is not in this Account', p_brand_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT u.reach INTO v_reach FROM public.users u WHERE u.account_id = p_account_id AND u.id = v_user_text::uuid;
  IF v_reach = 'all' THEN
    RETURN v_scope;
  END IF;
  SELECT coalesce(array_agg(s.id ORDER BY s.id), '{}') INTO v_scope FROM public.sub_accounts s
    WHERE s.account_id = p_account_id AND s.brand_id = p_brand_id AND s.id = ANY (v_scope);
  PERFORM set_config('tenancy.sub_account_ids', v_scope::text, true);
  PERFORM set_config('tenancy.seal', tenancy.seal(tenancy.settings()), true);
  RETURN v_scope;
END
$$;
REVOKE ALL ON FUNCTION tenancy.enter(uuid, uuid, text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.enter(uuid, uuid, text, text, text, uuid) TO mados_app;

CREATE OR REPLACE FUNCTION tenancy.visitor_scope(p_account_id uuid, p_brand_id uuid, p_kind text, p_token text)
  RETURNS uuid
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT t.sub_account_id FROM tenancy.public_tokens t
    JOIN public.sub_accounts s ON s.id = t.sub_account_id AND s.account_id = t.account_id
    JOIN public.accounts a ON a.id = t.account_id
    WHERE t.account_id = p_account_id AND s.brand_id = p_brand_id
      AND s.deleted_at IS NULL AND a.closed_at IS NULL
      AND t.kind = p_kind AND t.token_sha256 = tenancy.public_token_sha256(p_token)
  $$;

CREATE FUNCTION tenancy.public_token_bits(p_token text) RETURNS double precision
  LANGUAGE sql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT coalesce(-sum(c.n * ln(c.n / length(p_token)::double precision)) / ln(2), 0)
    FROM (SELECT count(*)::double precision AS n FROM regexp_split_to_table(p_token, '') AS ch GROUP BY ch) c
  $$;
REVOKE ALL ON FUNCTION tenancy.public_token_bits(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenancy.public_token_add(p_kind text, p_token text)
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
  IF tenancy.principal_kind() = 'visitor' THEN
    RAISE EXCEPTION 'a visitor may not give out a public token' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_token IS NULL OR length(p_token) < 22 OR length(p_token) > 512 THEN
    RAISE EXCEPTION 'a public token is 22 to 512 characters' USING ERRCODE = 'check_violation';
  END IF;
  IF tenancy.public_token_bits(p_token) < 64 THEN
    RAISE EXCEPTION 'a public token must be unguessable, and this one could be guessed' USING ERRCODE = 'check_violation';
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

CREATE OR REPLACE FUNCTION tenancy.move_offer(p_sub_account_id uuid, p_to_account_id uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_account uuid := tenancy.account_id();
BEGIN
  IF v_account IS NULL OR tenancy.sub_account_id() IS NOT NULL OR NOT (p_sub_account_id = ANY (tenancy.sub_account_ids())) THEN
    RAISE EXCEPTION 'Sub-account % is offered by its Account, at Account scope', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF tenancy.principal_kind() NOT IN ('user', 'connected-assistant', 'in-app-assistant', 'routine') THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, offers a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_to_account_id IS NULL OR p_to_account_id = v_account OR NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_to_account_id) THEN
    RAISE EXCEPTION 'there is no other Account %', p_to_account_id USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO tenancy.sub_account_moves (sub_account_id, account_id, to_account_id)
    VALUES (p_sub_account_id, v_account, p_to_account_id)
    ON CONFLICT (sub_account_id, account_id) DO UPDATE SET to_account_id = EXCLUDED.to_account_id, offered_at = now();
END
$$;

CREATE OR REPLACE FUNCTION tenancy.move_accept(p_sub_account_id uuid, p_brand_id uuid, p_action text, p_entry_id uuid)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_to uuid := tenancy.account_id();
  v_from uuid;
  v_name text;
  v_old_brand uuid;
  v_brand uuid;
  v_roles boolean := to_regclass('public.account_user_roles') IS NOT NULL AND to_regclass('public.sub_account_user_roles') IS NOT NULL;
  v_people uuid[];
  v_user uuid;
  v_email text;
  v_user_name text;
  v_new uuid;
  v_map jsonb := '{}';
  v_kept uuid[] := '{}';
  v_entries uuid[];
  v_before integer;
  t record;
  k record;
  v_constraint text;
  v_table text;
BEGIN
  IF v_to IS NULL OR tenancy.sub_account_id() IS NOT NULL THEN
    RAISE EXCEPTION 'a Sub-account is accepted at the receiving Account''s scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF tenancy.principal_kind() NOT IN ('user', 'connected-assistant', 'in-app-assistant', 'routine') THEN
    RAISE EXCEPTION 'only a User, or an agent acting for one, accepts a Sub-account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_action IS NULL OR btrim(p_action) = '' OR p_entry_id IS NULL THEN
    RAISE EXCEPTION 'a move names its action and its entry id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT m.account_id INTO v_from FROM tenancy.sub_account_moves m
    WHERE m.sub_account_id = p_sub_account_id AND m.to_account_id = v_to FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sub-account % is not offered to this Account', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.name, s.brand_id INTO v_name, v_old_brand FROM public.sub_accounts s
    WHERE s.id = p_sub_account_id AND s.account_id = v_from FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sub-account % is not in the Account that offered it', p_sub_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT b.id INTO v_brand FROM public.brands b
    WHERE b.account_id = v_to AND (b.id = p_brand_id OR (p_brand_id IS NULL AND b.is_default));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Brand % is not a Brand of this Account', coalesce(p_brand_id::text, '(default)') USING ERRCODE = 'invalid_parameter_value';
  END IF;

  DELETE FROM tenancy.sub_account_moves WHERE sub_account_id = p_sub_account_id AND account_id = v_from;
  INSERT INTO tenancy.moving (txid, sub_account_id) VALUES (pg_current_xact_id(), p_sub_account_id);
  SET CONSTRAINTS ALL DEFERRED;

  IF v_roles THEN
    SELECT coalesce(array_agg(DISTINCT u), '{}') INTO v_people FROM (
      SELECT user_id AS u FROM public.user_reach WHERE sub_account_id = p_sub_account_id AND account_id = v_from
      UNION SELECT user_id FROM public.sub_account_user_roles WHERE sub_account_id = p_sub_account_id AND account_id = v_from) x;
  ELSE
    SELECT coalesce(array_agg(DISTINCT user_id), '{}') INTO v_people FROM public.user_reach
      WHERE sub_account_id = p_sub_account_id AND account_id = v_from;
  END IF;
  FOREACH v_user IN ARRAY v_people LOOP
    IF v_roles AND EXISTS (SELECT 1 FROM public.account_user_roles WHERE account_id = v_from AND user_id = v_user) THEN
      DELETE FROM public.user_reach WHERE sub_account_id = p_sub_account_id AND account_id = v_from AND user_id = v_user;
      DELETE FROM public.sub_account_user_roles WHERE sub_account_id = p_sub_account_id AND account_id = v_from AND user_id = v_user;
      CONTINUE;
    END IF;
    IF v_roles AND EXISTS (
      SELECT 1 FROM public.sub_account_user_roles a JOIN public.roles r ON r.account_id = a.account_id AND r.id = a.role_id
      WHERE a.sub_account_id = p_sub_account_id AND a.account_id = v_from AND a.user_id = v_user AND r.sub_account_id IS NULL) THEN
      RAISE EXCEPTION 'User % holds a Role of the Account in %; give them a built-in Role or one of %''s own first', v_user, v_name, v_name
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    SELECT u.email, u.name INTO v_email, v_user_name FROM public.users u WHERE u.account_id = v_from AND u.id = v_user;
    SELECT u.id INTO v_new FROM public.users u WHERE u.account_id = v_to AND u.email = v_email;
    IF FOUND THEN
      UPDATE public.users SET deactivated_at = NULL, reach = CASE WHEN reach = 'none' THEN 'chosen' ELSE reach END
        WHERE account_id = v_to AND id = v_new;
    ELSE
      v_new := v_user;
      INSERT INTO public.users (account_id, id, email, name, reach) VALUES (v_to, v_new, v_email, v_user_name, 'chosen');
    END IF;
    v_map := v_map || jsonb_build_object(v_user::text, v_new::text);
    v_kept := v_kept || v_new;
  END LOOP;

  FOR t IN
    SELECT c.oid::regclass::text AS tab FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND tenancy.move_rule_of(n.nspname, c.relname) = 'dropped'
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sub_account_id' AND NOT a.attisdropped)
  LOOP
    EXECUTE format('DELETE FROM %s WHERE sub_account_id = $1 AND account_id = $2', t.tab) USING p_sub_account_id, v_from;
  END LOOP;

  FOR k IN
    SELECT c.conrelid::regclass::text AS tab, a.attname::text AS col, a.attnotnull AS required
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[2]
    JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE c.contype = 'f' AND c.confrelid = 'public.users'::regclass AND cardinality(c.conkey) = 2
      AND tenancy.move_rule_of(n.nspname, r.relname) IS NULL
      AND EXISTS (SELECT 1 FROM pg_attribute s WHERE s.attrelid = c.conrelid AND s.attname = 'sub_account_id' AND NOT s.attisdropped)
      AND (SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = c.conkey[1]) = 'account_id'
  LOOP
    EXECUTE format('UPDATE %s SET %I = ($3 ->> %I::text)::uuid WHERE sub_account_id = $1 AND account_id = $2 AND $3 ? %I::text AND %I::text <> $3 ->> %I::text',
                   k.tab, k.col, k.col, k.col, k.col, k.col)
      USING p_sub_account_id, v_from, v_map;
    IF k.required THEN
      EXECUTE format('DELETE FROM %s WHERE sub_account_id = $1 AND account_id = $2 AND NOT (%I = ANY ($3))', k.tab, k.col)
        USING p_sub_account_id, v_from, v_kept;
    ELSE
      EXECUTE format('UPDATE %s SET %I = NULL WHERE sub_account_id = $1 AND account_id = $2 AND %I IS NOT NULL AND NOT (%I = ANY ($3))', k.tab, k.col, k.col, k.col)
        USING p_sub_account_id, v_from, v_kept;
    END IF;
  END LOOP;

  SELECT coalesce(array_agg(id), '{}') INTO v_entries FROM public.activity_log
    WHERE account_id = v_from AND sub_account_id = p_sub_account_id;
  LOOP
    v_before := cardinality(v_entries);
    SELECT coalesce(array_agg(e.id), '{}') INTO v_entries FROM public.activity_log e
      WHERE e.account_id = v_from AND e.id = ANY (v_entries)
        AND NOT EXISTS (SELECT 1 FROM public.activity_log o WHERE o.account_id = v_from AND o.undo_of = e.id AND NOT (o.id = ANY (v_entries)))
        AND NOT EXISTS (SELECT 1 FROM public.activity_log o WHERE o.account_id = v_from AND o.id = e.undo_of AND NOT (o.id = ANY (v_entries)));
    EXIT WHEN cardinality(v_entries) = v_before;
  END LOOP;
  UPDATE public.activity_log_lines SET account_id = v_to WHERE account_id = v_from AND entry_id = ANY (v_entries);
  UPDATE public.activity_log SET account_id = v_to WHERE account_id = v_from AND id = ANY (v_entries);
  DELETE FROM public.activity_log_lines WHERE account_id = v_from AND sub_account_id = p_sub_account_id;

  FOR t IN
    SELECT c.oid::regclass::text AS tab
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = current_user AND n.nspname <> 'drizzle'
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sub_account_id' AND NOT a.attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'account_id' AND NOT a.attisdropped)
      AND c.oid NOT IN ('public.activity_log'::regclass, 'public.activity_log_lines'::regclass,
                        'tenancy.sub_account_moves'::regclass, 'tenancy.moving'::regclass)
      AND tenancy.move_rule_of(n.nspname, c.relname) IS NULL
    ORDER BY (c.oid = 'public.records'::regclass) DESC, (n.nspname = 'public' AND c.relname = 'roles') DESC, 1
  LOOP
    EXECUTE format('UPDATE %s SET account_id = $3 WHERE sub_account_id = $1 AND account_id = $2', t.tab) USING p_sub_account_id, v_from, v_to;
  END LOOP;

  UPDATE public.sub_accounts SET account_id = v_to, brand_id = v_brand WHERE id = p_sub_account_id AND account_id = v_from;
  FOREACH v_user IN ARRAY v_people LOOP
    UPDATE public.users u SET deactivated_at = now()
      WHERE u.account_id = v_from AND u.id = v_user AND u.deactivated_at IS NULL AND u.reach <> 'all'
        AND NOT EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = v_from AND r.user_id = v_user)
        AND NOT (v_roles AND EXISTS (SELECT 1 FROM public.account_user_roles r WHERE r.account_id = v_from AND r.user_id = v_user));
  END LOOP;
  BEGIN
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME, v_table = TABLE_NAME;
    RAISE EXCEPTION 'Sub-account % cannot move yet: a row of % (%) still points into its Account', v_name, v_table, v_constraint
      USING ERRCODE = 'foreign_key_violation';
  END;
  DELETE FROM tenancy.moving WHERE txid = pg_current_xact_id() AND sub_account_id = p_sub_account_id;

  INSERT INTO public.activity_log (account_id, sub_account_id, id, principal_kind, principal_id, action, action_class, reason)
    VALUES (v_from, NULL, p_entry_id, 'system', 'sub-account-move', p_action, 'irreversible',
            format('%s moved to another Account, which accepted it', v_name));
  INSERT INTO public.activity_log_lines (account_id, entry_id, line, sub_account_id, record_kind, record_id, before, after, version_before, version_after)
    VALUES (v_from, p_entry_id, 1, NULL, 'sub-account', p_sub_account_id,
            jsonb_build_object('name', v_name, 'accountId', v_from, 'brandId', v_old_brand),
            jsonb_build_object('name', v_name, 'accountId', v_to), NULL, 1);
  RETURN v_from;
END
$$;
