-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE shared_items (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  kind text NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  setting_key text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  locked boolean NOT NULL DEFAULT false,
  linked uuid[] NOT NULL DEFAULT '{}',
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);

CREATE TABLE shared_item_versions (
  account_id uuid NOT NULL,
  item_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  definition jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, item_id, version),
  FOREIGN KEY (account_id, item_id) REFERENCES shared_items (account_id, id)
);

CREATE TABLE shared_item_copies (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  item_id uuid NOT NULL,
  id uuid NOT NULL,
  object_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  state text NOT NULL CHECK (state IN ('following', 'overridden', 'unlinked')),
  bindings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(bindings) = 'array'),
  parts jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(parts) = 'object'),
  enabled boolean NOT NULL DEFAULT true,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, item_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, item_id) REFERENCES shared_items (account_id, id)
);
CREATE INDEX shared_item_copies_by_id ON shared_item_copies (account_id, id);

CREATE TABLE shared_item_pushes (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  item_id uuid NOT NULL,
  version integer NOT NULL,
  stage_size integer NOT NULL CHECK (stage_size >= 1),
  status text NOT NULL CHECK (status IN ('running', 'paused', 'finished', 'rolled-back')),
  results jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(results) = 'array'),
  entry_id uuid,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, item_id) REFERENCES shared_items (account_id, id)
);

ALTER TABLE shared_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_items FORCE ROW LEVEL SECURITY;
ALTER TABLE shared_item_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_item_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE shared_item_copies ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_item_copies FORCE ROW LEVEL SECURITY;
ALTER TABLE shared_item_pushes ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_item_pushes FORCE ROW LEVEL SECURITY;

CREATE POLICY migrator_all ON shared_items TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY migrator_all ON shared_item_versions TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY migrator_all ON shared_item_copies TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY migrator_all ON shared_item_pushes TO mados_migrator USING (true) WITH CHECK (true);

CREATE POLICY app_read ON shared_items FOR SELECT TO mados_app USING (account_id = tenancy.account_id());
CREATE POLICY app_insert ON shared_items FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
CREATE POLICY app_update ON shared_items FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);

CREATE POLICY app_read ON shared_item_versions FOR SELECT TO mados_app USING (account_id = tenancy.account_id());
CREATE POLICY app_insert ON shared_item_versions FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
CREATE POLICY app_update ON shared_item_versions FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);

CREATE POLICY app_in_scope ON shared_item_copies TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

CREATE POLICY app_read ON shared_item_pushes FOR SELECT TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
CREATE POLICY app_insert ON shared_item_pushes FOR INSERT TO mados_app
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);
CREATE POLICY app_update ON shared_item_pushes FOR UPDATE TO mados_app
  USING (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL)
  WITH CHECK (account_id = tenancy.account_id() AND tenancy.sub_account_id() IS NULL);

GRANT SELECT, INSERT, UPDATE ON shared_items, shared_item_versions, shared_item_copies, shared_item_pushes TO mados_app;
