-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE SCHEMA permissions;
GRANT USAGE ON SCHEMA permissions TO mados_app;

CREATE FUNCTION permissions.valid_rights(p_rights text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$
    SELECT p_rights IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM unnest(p_rights) AS r
        WHERE r IS NULL
           OR r !~ '^[a-z][a-z0-9-]{0,62}:(view|create|edit|delete|export|send|publish|refund|manage-settings)$'
      )
      AND cardinality(p_rights) = (SELECT count(DISTINCT r) FROM unnest(p_rights) AS r)
  $$;

CREATE FUNCTION permissions.valid_field_keys(p_keys text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$
    SELECT p_keys IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM unnest(p_keys) AS k WHERE k IS NULL OR k !~ '^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$'
      )
      AND cardinality(p_keys) = (SELECT count(DISTINCT k) FROM unnest(p_keys) AS k)
  $$;

CREATE TABLE roles (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  name text NOT NULL CHECK (
    btrim(name) <> '' AND char_length(name) <= 80 AND lower(btrim(name)) NOT IN ('owner', 'admin', 'user')
  ),
  rights text[] NOT NULL DEFAULT '{}' CHECK (permissions.valid_rights(rights)),
  only_assigned boolean NOT NULL DEFAULT false,
  hidden_fields text[] NOT NULL DEFAULT '{}' CHECK (permissions.valid_field_keys(hidden_fields)),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX roles_one_name ON roles (
  account_id, coalesce(sub_account_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(btrim(name))
) WHERE deleted_at IS NULL;
CREATE INDEX roles_by_sub_account ON roles (account_id, sub_account_id);

CREATE TABLE account_user_roles (
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  built_in text CHECK (built_in IN ('owner', 'admin', 'user')),
  role_id uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, role_id) REFERENCES roles (account_id, id),
  CHECK (num_nonnulls(built_in, role_id) = 1)
);
CREATE INDEX account_user_roles_by_role ON account_user_roles (account_id, role_id) WHERE role_id IS NOT NULL;

CREATE TABLE sub_account_user_roles (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  user_id uuid NOT NULL,
  built_in text CHECK (built_in IN ('owner', 'admin', 'user')),
  role_id uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, user_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, role_id) REFERENCES roles (account_id, id),
  CHECK (num_nonnulls(built_in, role_id) = 1)
);
CREATE INDEX sub_account_user_roles_by_role ON sub_account_user_roles (account_id, role_id) WHERE role_id IS NOT NULL;
CREATE INDEX sub_account_user_roles_by_user ON sub_account_user_roles (account_id, user_id);

CREATE FUNCTION permissions.holders(p_account_id uuid, p_role_id uuid) RETURNS SETOF uuid
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT user_id FROM public.account_user_roles WHERE account_id = p_account_id AND role_id = p_role_id
    UNION
    SELECT user_id FROM public.sub_account_user_roles WHERE account_id = p_account_id AND role_id = p_role_id
  $$;
REVOKE ALL ON FUNCTION permissions.holders(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION permissions.role_holders(p_role_id uuid) RETURNS SETOF uuid
  LANGUAGE sql STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT permissions.holders(tenancy.account_id(), p_role_id) WHERE tenancy.account_id() IS NOT NULL $$;
REVOKE ALL ON FUNCTION permissions.role_holders(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION permissions.role_holders(uuid) TO mados_app;

CREATE FUNCTION permissions.bump_users(p_account_id uuid, p_user_ids uuid[]) RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    UPDATE public.users SET permission_version = permission_version + 1
    WHERE account_id = p_account_id AND id = ANY (p_user_ids)
  $$;
REVOKE ALL ON FUNCTION permissions.bump_users(uuid, uuid[]) FROM PUBLIC;

CREATE FUNCTION permissions.roles_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF (NEW.account_id, NEW.id, NEW.sub_account_id) IS DISTINCT FROM (OLD.account_id, OLD.id, OLD.sub_account_id) THEN
    RAISE EXCEPTION 'a Role''s Account, Sub-account and id never change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM permissions.holders(OLD.account_id, OLD.id)) THEN
    RAISE EXCEPTION 'Role % is held by a User, so it cannot be deleted', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.rights, NEW.only_assigned, NEW.hidden_fields, NEW.deleted_at)
     IS DISTINCT FROM (OLD.rights, OLD.only_assigned, OLD.hidden_fields, OLD.deleted_at) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER roles_before_update BEFORE UPDATE ON roles
  FOR EACH ROW EXECUTE FUNCTION permissions.roles_before_update();

CREATE FUNCTION permissions.roles_after_update() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.version <> OLD.version THEN
    PERFORM permissions.bump_users(NEW.account_id, ARRAY(SELECT permissions.holders(NEW.account_id, NEW.id)));
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER roles_after_update AFTER UPDATE ON roles
  FOR EACH ROW EXECUTE FUNCTION permissions.roles_after_update();

CREATE FUNCTION permissions.assignment_check() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_sub_account_id uuid := (to_jsonb(NEW) ->> 'sub_account_id')::uuid;
BEGIN
  IF NEW.role_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.roles
    WHERE account_id = NEW.account_id AND id = NEW.role_id AND deleted_at IS NULL
      AND (sub_account_id IS NULL OR sub_account_id IS NOT DISTINCT FROM v_sub_account_id)
  ) THEN
    RAISE EXCEPTION 'Role % does not exist here', NEW.role_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION permissions.assignment_bump() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.account_id, NEW.user_id) IS NOT DISTINCT FROM (OLD.account_id, OLD.user_id) THEN
    IF (NEW.built_in, NEW.role_id) IS DISTINCT FROM (OLD.built_in, OLD.role_id) THEN
      PERFORM permissions.bump_users(NEW.account_id, ARRAY[NEW.user_id]);
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM permissions.bump_users(NEW.account_id, ARRAY[NEW.user_id]);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM permissions.bump_users(OLD.account_id, ARRAY[OLD.user_id]);
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER account_user_roles_check BEFORE INSERT OR UPDATE ON account_user_roles
  FOR EACH ROW EXECUTE FUNCTION permissions.assignment_check();
CREATE TRIGGER account_user_roles_bump AFTER INSERT OR UPDATE OR DELETE ON account_user_roles
  FOR EACH ROW EXECUTE FUNCTION permissions.assignment_bump();
CREATE TRIGGER sub_account_user_roles_check BEFORE INSERT OR UPDATE ON sub_account_user_roles
  FOR EACH ROW EXECUTE FUNCTION permissions.assignment_check();
CREATE TRIGGER sub_account_user_roles_bump AFTER INSERT OR UPDATE OR DELETE ON sub_account_user_roles
  FOR EACH ROW EXECUTE FUNCTION permissions.assignment_bump();

REVOKE ALL ON FUNCTION permissions.roles_before_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION permissions.roles_after_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION permissions.assignment_check() FROM PUBLIC;
REVOKE ALL ON FUNCTION permissions.assignment_bump() FROM PUBLIC;

ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE roles FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON roles TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON roles TO mados_app
  USING (
    account_id = tenancy.account_id()
    AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids()))
  )
  WITH CHECK (
    account_id = tenancy.account_id()
    AND CASE WHEN sub_account_id IS NULL THEN tenancy.sub_account_id() IS NULL
             ELSE sub_account_id = ANY (tenancy.sub_account_ids()) END
  );
GRANT SELECT, INSERT, UPDATE ON roles TO mados_app;

ALTER TABLE account_user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_user_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON account_user_roles TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_account ON account_user_roles TO mados_app
  USING (account_id = tenancy.account_id())
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON account_user_roles TO mados_app;

ALTER TABLE sub_account_user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE sub_account_user_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON sub_account_user_roles TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON sub_account_user_roles TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON sub_account_user_roles TO mados_app;
