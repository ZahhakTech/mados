-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DO $$
BEGIN
  BEGIN
    CREATE ROLE mados_migrator LOGIN;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN
    NULL;
  END;
  BEGIN
    CREATE ROLE mados_app LOGIN;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN
    NULL;
  END;
END
$$;

DO $$
DECLARE
  wanted CONSTANT jsonb := '{
    "mados_migrator": ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls"],
    "mados_app": ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "rolinherit"]
  }';
  names CONSTANT jsonb := '{
    "rolsuper": "NOSUPERUSER", "rolcreatedb": "NOCREATEDB", "rolcreaterole": "NOCREATEROLE",
    "rolreplication": "NOREPLICATION", "rolbypassrls": "NOBYPASSRLS", "rolinherit": "NOINHERIT"
  }';
  role_name text;
  attribute text;
  found jsonb;
  off text[];
BEGIN
  FOR role_name IN SELECT jsonb_object_keys(wanted) LOOP
    SELECT to_jsonb(r) INTO found FROM pg_catalog.pg_roles r WHERE r.rolname = role_name;
    off := '{}';
    FOR attribute IN SELECT jsonb_array_elements_text(wanted -> role_name) LOOP
      IF (found ->> attribute)::boolean THEN
        off := off || (names ->> attribute);
      END IF;
    END LOOP;
    IF cardinality(off) > 0 THEN
      EXECUTE format('ALTER ROLE %I %s', role_name, array_to_string(off, ' '));
    END IF;
  END LOOP;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE %I TO mados_migrator', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO mados_app', current_database());
END
$$;

GRANT USAGE, CREATE ON SCHEMA public TO mados_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
