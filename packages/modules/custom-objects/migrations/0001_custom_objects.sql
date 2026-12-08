-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE custom_objects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(key) <= 50),
  singular text NOT NULL CHECK (btrim(singular) <> '' AND char_length(singular) <= 100),
  plural text NOT NULL CHECK (btrim(plural) <> '' AND char_length(plural) <= 100),
  icon text CHECK (char_length(icon) <= 100),
  name_field_id uuid NOT NULL,
  rights_module text NOT NULL CHECK (rights_module ~ '^[a-z][a-z0-9-]{0,62}$'),
  link_label_ids uuid[] NOT NULL DEFAULT '{}',
  template_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, name_field_id) REFERENCES custom_fields (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX custom_objects_one_key ON custom_objects (sub_account_id, key);
CREATE INDEX custom_objects_by_plural ON custom_objects (sub_account_id, lower(plural)) WHERE deleted_at IS NULL;

CREATE TABLE custom_object_fields (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  object_id uuid NOT NULL,
  field_id uuid NOT NULL,
  is_unique boolean NOT NULL DEFAULT false,
  PRIMARY KEY (sub_account_id, account_id, field_id),
  FOREIGN KEY (sub_account_id, account_id, object_id) REFERENCES custom_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, field_id) REFERENCES custom_fields (sub_account_id, account_id, id)
);

CREATE TABLE custom_object_imports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  object_id uuid NOT NULL,
  file_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  rows integer NOT NULL CHECK (rows >= 0),
  added integer NOT NULL DEFAULT 0,
  updated integer NOT NULL DEFAULT 0,
  rejected integer NOT NULL DEFAULT 0,
  linked integer NOT NULL DEFAULT 0,
  unlinked integer NOT NULL DEFAULT 0,
  rejected_file_id uuid,
  entry_id uuid,
  results jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(results) = 'array'),
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, object_id) REFERENCES custom_objects (sub_account_id, account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['custom_objects', 'custom_object_fields', 'custom_object_imports'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON custom_objects, custom_object_fields, custom_object_imports TO mados_app;
