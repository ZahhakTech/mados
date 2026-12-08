-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.platform_user_names_set(p_user uuid, p_first text, p_last text)
  RETURNS TABLE (o_first text, o_last text, o_name text, o_version bigint)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  t tenancy.tenant := tenancy.current();
  v_user uuid := permissions.caller_user();
  v_first text := btrim(coalesce(p_first, ''));
  v_last text := btrim(coalesce(p_last, ''));
BEGIN
  IF t.account_id IS NULL OR p_user IS NULL THEN
    RAISE EXCEPTION 'a User''s name is changed inside a tenant transaction, by their id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF permissions.caller_may_tool('users.update') IS NOT TRUE THEN
    RAISE EXCEPTION 'your Role here may not change a profile' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_user IS DISTINCT FROM p_user AND permissions.caller_may_tool('users.restore') IS NOT TRUE THEN
    RAISE EXCEPTION 'only the User changes their own name, or a Role here that may manage Users' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF t.sub_account_id IS NOT NULL AND v_user IS DISTINCT FROM p_user THEN
    IF NOT EXISTS (
         SELECT 1 FROM public.users u
          WHERE u.account_id = t.account_id AND u.id = p_user
            AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM public.user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = t.sub_account_id))) THEN
      RAISE EXCEPTION 'only a User who works here has their name changed from here' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF v_first = '' AND v_last = '' THEN
    RAISE EXCEPTION 'a User has a first or a last name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF length(v_first) > 100 OR length(v_last) > 100 THEN
    RAISE EXCEPTION 'a first or last name holds at most 100 characters' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    UPDATE public.users u SET first_name = v_first, last_name = v_last
     WHERE u.account_id = t.account_id AND u.id = p_user
    RETURNING u.first_name, u.last_name, u.name, u.name_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such User' USING ERRCODE = 'no_data_found';
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.platform_user_names_set(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_user_names_set(uuid, text, text) TO mados_app;

CREATE TABLE public.platform_sign_in_names (
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  asks bigint NOT NULL DEFAULT 1,
  asked_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz,
  tried_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  PRIMARY KEY (account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES public.users (account_id, id) ON DELETE CASCADE
);
CREATE INDEX platform_sign_in_names_waiting ON public.platform_sign_in_names (asked_at) WHERE synced_at IS NULL;
ALTER TABLE public.platform_sign_in_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_sign_in_names FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.platform_sign_in_names TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON public.platform_sign_in_names TO mados_app USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());
REVOKE ALL ON public.platform_sign_in_names FROM PUBLIC;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.platform_sign_in_names', 'stays', 'An Account''s own queue of names for its sign-in service, of its own Users; nothing of it belongs to a Sub-account.');

CREATE FUNCTION public.platform_user_names_queue() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.platform_sign_in_names AS q (account_id, user_id) VALUES (NEW.account_id, NEW.id)
  ON CONFLICT (account_id, user_id) DO UPDATE
    SET asks = q.asks + 1, asked_at = now(), synced_at = NULL, tried_at = NULL, attempts = 0, last_error = NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.platform_user_names_queue() FROM PUBLIC;

CREATE TRIGGER platform_user_names_queue
  AFTER UPDATE ON public.users
  FOR EACH ROW
  WHEN (OLD.first_name IS DISTINCT FROM NEW.first_name OR OLD.last_name IS DISTINCT FROM NEW.last_name)
  EXECUTE FUNCTION public.platform_user_names_queue();

CREATE FUNCTION public.platform_sign_in_names_waiting(p_limit integer)
  RETURNS TABLE (account_id uuid, user_id uuid, asks bigint, email text, first_name text, last_name text, name text, host text)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT q.account_id, q.user_id, q.asks, u.email, u.first_name, u.last_name, u.name,
           (SELECT h.host FROM identity.hosts h WHERE h.account_id = q.account_id AND h.kind = 'app' AND h.removed_at IS NULL ORDER BY h.created_at LIMIT 1)
      FROM public.platform_sign_in_names q JOIN public.users u ON u.account_id = q.account_id AND u.id = q.user_id
     WHERE q.synced_at IS NULL AND q.attempts < 50
       AND (q.tried_at IS NULL OR q.tried_at + least(q.attempts, 60) * interval '30 seconds' <= now())
     ORDER BY q.attempts, q.asked_at LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION public.platform_sign_in_names_waiting(integer) FROM PUBLIC;

CREATE FUNCTION public.platform_sign_in_name_synced(p_account uuid, p_user uuid, p_asks bigint) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE public.platform_sign_in_names SET synced_at = now(), last_error = NULL
     WHERE account_id = p_account AND user_id = p_user AND asks = p_asks AND synced_at IS NULL
  $$;
REVOKE ALL ON FUNCTION public.platform_sign_in_name_synced(uuid, uuid, bigint) FROM PUBLIC;

CREATE FUNCTION public.platform_sign_in_name_failed(p_account uuid, p_user uuid, p_asks bigint, p_error text) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE public.platform_sign_in_names
       SET attempts = attempts + 1, tried_at = now(), last_error = left(coalesce(p_error, 'failed'), 2000)
     WHERE account_id = p_account AND user_id = p_user AND asks = p_asks AND synced_at IS NULL
  $$;
REVOKE ALL ON FUNCTION public.platform_sign_in_name_failed(uuid, uuid, bigint, text) FROM PUBLIC;
