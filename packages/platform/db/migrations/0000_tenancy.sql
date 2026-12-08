-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA tenancy;
GRANT USAGE ON SCHEMA tenancy TO mados_app;

CREATE FUNCTION tenancy.account_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('tenancy.account_id', true), '')::uuid $$;

CREATE FUNCTION tenancy.sub_account_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('tenancy.sub_account_id', true), '')::uuid $$;

CREATE FUNCTION tenancy.sub_account_ids() RETURNS uuid[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(nullif(current_setting('tenancy.sub_account_ids', true), '')::uuid[], '{}'::uuid[]) $$;

CREATE TABLE accounts (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (btrim(name) <> ''),
  kind text NOT NULL CHECK (kind IN ('agency', 'single-business')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE brands (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);
CREATE UNIQUE INDEX brands_one_default ON brands (account_id) WHERE is_default;

CREATE TABLE sub_accounts (
  id uuid NOT NULL UNIQUE,
  account_id uuid NOT NULL REFERENCES accounts (id),
  brand_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, account_id),
  FOREIGN KEY (account_id, brand_id) REFERENCES brands (account_id, id)
);
CREATE INDEX sub_accounts_by_account ON sub_accounts (account_id, brand_id);

CREATE TABLE users (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(btrim(email)) AND position('@' IN email) > 1),
  name text NOT NULL CHECK (btrim(name) <> ''),
  reach text NOT NULL DEFAULT 'none' CHECK (reach IN ('all', 'chosen', 'none')),
  permission_version bigint NOT NULL DEFAULT 1,
  deactivated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, email)
);

CREATE TABLE user_reach (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, user_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id) ON DELETE CASCADE
);
CREATE INDEX user_reach_by_user ON user_reach (account_id, user_id);

CREATE TABLE records (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (
    kind ~ '^(contact|company|opportunity|task|project|ticket|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
  ),
  id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, kind, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE FUNCTION tenancy.records_keep_identity() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF (NEW.sub_account_id, NEW.account_id, NEW.kind, NEW.id)
     IS DISTINCT FROM (OLD.sub_account_id, OLD.account_id, OLD.kind, OLD.id) THEN
    RAISE EXCEPTION 'a Record''s Sub-account, Account, kind and id never change'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER records_keep_identity BEFORE UPDATE ON records
  FOR EACH ROW EXECUTE FUNCTION tenancy.records_keep_identity();

CREATE TABLE custom_fields (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (
    kind ~ '^(contact|company|opportunity|task|project|ticket|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
  ),
  index_type text NOT NULL CHECK (index_type IN ('text', 'number', 'date', 'boolean')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, id, kind, index_type),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE custom_field_index (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  field_id uuid NOT NULL,
  record_id uuid NOT NULL,
  position smallint NOT NULL DEFAULT 0 CHECK (position >= 0),
  kind text NOT NULL,
  index_type text NOT NULL,
  value_text text CHECK (octet_length(value_text) <= 2048),
  value_number numeric,
  value_date date,
  value_boolean boolean,
  PRIMARY KEY (sub_account_id, account_id, field_id, record_id, position),
  FOREIGN KEY (sub_account_id, account_id, field_id, kind, index_type)
    REFERENCES custom_fields (sub_account_id, account_id, id, kind, index_type) ON DELETE CASCADE,
  FOREIGN KEY (sub_account_id, account_id, kind, record_id)
    REFERENCES records (sub_account_id, account_id, kind, id) ON DELETE CASCADE,
  CHECK (num_nonnulls(value_text, value_number, value_date, value_boolean) = 1),
  CHECK (CASE index_type
    WHEN 'text' THEN value_text IS NOT NULL
    WHEN 'number' THEN value_number IS NOT NULL
    WHEN 'date' THEN value_date IS NOT NULL
    WHEN 'boolean' THEN value_boolean IS NOT NULL
  END)
);
CREATE INDEX custom_field_index_text ON custom_field_index (sub_account_id, field_id, value_text) WHERE value_text IS NOT NULL;
CREATE INDEX custom_field_index_number ON custom_field_index (sub_account_id, field_id, value_number) WHERE value_number IS NOT NULL;
CREATE INDEX custom_field_index_date ON custom_field_index (sub_account_id, field_id, value_date) WHERE value_date IS NOT NULL;
CREATE INDEX custom_field_index_boolean ON custom_field_index (sub_account_id, field_id, value_boolean) WHERE value_boolean IS NOT NULL;
CREATE INDEX custom_field_index_by_record ON custom_field_index (sub_account_id, account_id, kind, record_id);

CREATE FUNCTION tenancy.users_bump_permission_version() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.reach IS DISTINCT FROM OLD.reach OR NEW.deactivated_at IS DISTINCT FROM OLD.deactivated_at THEN
    NEW.permission_version := OLD.permission_version + 1;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER users_bump_permission_version BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION tenancy.users_bump_permission_version();

CREATE FUNCTION tenancy.user_reach_bump_permission_version() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    UPDATE public.users SET permission_version = permission_version + 1
      WHERE account_id = NEW.account_id AND id = NEW.user_id;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    UPDATE public.users SET permission_version = permission_version + 1
      WHERE account_id = OLD.account_id AND id = OLD.user_id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER user_reach_bump_permission_version AFTER INSERT OR UPDATE OR DELETE ON user_reach
  FOR EACH ROW EXECUTE FUNCTION tenancy.user_reach_bump_permission_version();

REVOKE ALL ON FUNCTION tenancy.records_keep_identity() FROM PUBLIC;
REVOKE ALL ON FUNCTION tenancy.users_bump_permission_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION tenancy.user_reach_bump_permission_version() FROM PUBLIC;

CREATE FUNCTION tenancy.enter(
  p_account_id uuid,
  p_sub_account_id uuid,
  p_principal_kind text,
  p_principal_id text,
  p_on_behalf_of text
) RETURNS uuid[]
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_user_text text;
  v_user_id uuid;
  v_reach text;
  v_scope uuid[];
BEGIN
  IF coalesce(current_setting('tenancy.account_id', true), '') <> '' THEN
    RAISE EXCEPTION 'this transaction already has a tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'a tenant context needs an Account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_principal_kind IS NULL OR p_principal_kind NOT IN (
    'user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow',
    'app', 'operator', 'import', 'member', 'visitor'
  ) THEN
    RAISE EXCEPTION 'unknown principal kind %', p_principal_kind USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(p_principal_id, '') = '' THEN
    RAISE EXCEPTION 'a principal needs an id' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_principal_kind = 'operator' THEN
    RAISE EXCEPTION 'operators reach customer data only with the customer''s approval, which is not built yet'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.accounts WHERE id = p_account_id) THEN
    RAISE EXCEPTION 'Account % does not exist', p_account_id USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_user_text := CASE WHEN p_principal_kind = 'user' THEN p_principal_id ELSE p_on_behalf_of END;
  IF v_user_text IS NOT NULL THEN
    IF v_user_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'User id % is not a UUID', v_user_text USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_user_id := v_user_text::uuid;
    SELECT reach INTO v_reach FROM public.users
      WHERE account_id = p_account_id AND id = v_user_id AND deactivated_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'User % is not an active User of this Account', v_user_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF p_sub_account_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.sub_accounts WHERE id = p_sub_account_id AND account_id = p_account_id) THEN
      RAISE EXCEPTION 'Sub-account % is not in this Account', p_sub_account_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_user_id IS NOT NULL AND NOT (
      v_reach = 'all'
      OR (v_reach = 'chosen' AND EXISTS (
        SELECT 1 FROM public.user_reach
        WHERE sub_account_id = p_sub_account_id AND account_id = p_account_id AND user_id = v_user_id
      ))
    ) THEN
      RAISE EXCEPTION 'Sub-account % is outside the reach of User %', p_sub_account_id, v_user_id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    v_scope := ARRAY[p_sub_account_id];
  ELSE
    IF v_user_id IS NULL THEN
      RAISE EXCEPTION 'Account scope needs a User whose reach it covers' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_reach = 'all' THEN
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_scope
        FROM public.sub_accounts WHERE account_id = p_account_id;
    ELSIF v_reach = 'chosen' THEN
      SELECT coalesce(array_agg(sub_account_id ORDER BY sub_account_id), '{}') INTO v_scope
        FROM public.user_reach WHERE account_id = p_account_id AND user_id = v_user_id;
    ELSE
      v_scope := '{}';
    END IF;
  END IF;

  PERFORM set_config('tenancy.account_id', p_account_id::text, true);
  PERFORM set_config('tenancy.sub_account_id', coalesce(p_sub_account_id::text, ''), true);
  PERFORM set_config('tenancy.sub_account_ids', v_scope::text, true);
  PERFORM set_config('tenancy.principal_kind', p_principal_kind, true);
  PERFORM set_config('tenancy.principal_id', p_principal_id, true);
  PERFORM set_config('tenancy.on_behalf_of', coalesce(p_on_behalf_of, ''), true);
  RETURN v_scope;
END
$$;
REVOKE ALL ON FUNCTION tenancy.enter(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.enter(uuid, uuid, text, text, text) TO mados_app;

ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON accounts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON accounts TO mados_app
  USING (id = tenancy.account_id()) WITH CHECK (id = tenancy.account_id());
GRANT SELECT, UPDATE ON accounts TO mados_app;

ALTER TABLE brands ENABLE ROW LEVEL SECURITY;
ALTER TABLE brands FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON brands TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON brands TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON brands TO mados_app;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON users TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON users TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON users TO mados_app;

ALTER TABLE user_reach ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_reach FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON user_reach TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON user_reach TO mados_app
  USING (account_id = tenancy.account_id()) WITH CHECK (account_id = tenancy.account_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON user_reach TO mados_app;

ALTER TABLE sub_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sub_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sub_accounts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope_select ON sub_accounts FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_in_scope_update ON sub_accounts FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_in_scope_delete ON sub_accounts FOR DELETE TO mados_app
  USING (account_id = tenancy.account_id() AND id = ANY (tenancy.sub_account_ids()));
CREATE POLICY app_create_in_account_scope ON sub_accounts FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON sub_accounts TO mados_app;

ALTER TABLE records ENABLE ROW LEVEL SECURITY;
ALTER TABLE records FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON records TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON records TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON records TO mados_app;

ALTER TABLE custom_fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_fields FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON custom_fields TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON custom_fields TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON custom_fields TO mados_app;

ALTER TABLE custom_field_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_field_index FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON custom_field_index TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON custom_field_index TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON custom_field_index TO mados_app;
