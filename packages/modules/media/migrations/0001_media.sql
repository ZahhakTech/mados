-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE media_folders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 255),
  parent_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, parent_id) REFERENCES media_folders (sub_account_id, account_id, id)
);
CREATE INDEX media_folders_by_parent ON media_folders (sub_account_id, parent_id) WHERE deleted_at IS NULL;

CREATE TABLE media_files (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 255),
  kind text NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'document', 'other')),
  folder_id uuid,
  file_version integer NOT NULL CHECK (file_version > 0),
  versions integer[] NOT NULL DEFAULT '{1}',
  owned_file_id uuid NOT NULL,
  uploaded_by text NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  purge_at timestamptz,
  purged_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, folder_id) REFERENCES media_folders (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, owned_file_id) REFERENCES owned_files (sub_account_id, account_id, id),
  CHECK ((deleted_at IS NULL) = (purge_at IS NULL))
);
CREATE INDEX media_files_by_folder ON media_files (sub_account_id, folder_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX media_files_by_time ON media_files (sub_account_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX media_files_in_trash ON media_files (sub_account_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

CREATE TABLE media_file_versions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  file_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  content_type text NOT NULL,
  size bigint NOT NULL CHECK (size >= 0),
  width integer CHECK (width > 0),
  height integer CHECK (height > 0),
  storage_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, file_id, version),
  FOREIGN KEY (sub_account_id, account_id, file_id) REFERENCES media_files (sub_account_id, account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['media_folders', 'media_files', 'media_file_versions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO mados_app', t);
  END LOOP;
END
$$;
