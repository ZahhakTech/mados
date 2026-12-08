-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE record_state (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  record_id uuid NOT NULL,
  kind text NOT NULL,
  owner_id uuid,
  fields jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(fields) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, record_id),
  FOREIGN KEY (sub_account_id, account_id, kind, record_id) REFERENCES records (sub_account_id, account_id, kind, id),
  FOREIGN KEY (account_id, owner_id) REFERENCES users (account_id, id)
);
CREATE INDEX record_state_by_owner ON record_state (sub_account_id, owner_id, record_id) WHERE owner_id IS NOT NULL;

CREATE TABLE record_followers (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  record_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, record_id, user_id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id)
);
CREATE INDEX record_followers_by_user ON record_followers (sub_account_id, user_id, record_id);

CREATE TABLE tags (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 100),
  color text,
  category text CHECK (category IS NULL OR btrim(category) <> ''),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX tags_one_name ON tags (sub_account_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE record_tags (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  record_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, record_id, tag_id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, tag_id) REFERENCES tags (sub_account_id, account_id, id)
);
CREATE INDEX record_tags_by_tag ON record_tags (sub_account_id, tag_id, record_id);

CREATE TABLE field_folders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  position integer NOT NULL DEFAULT 0,
  is_default boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  CHECK (NOT is_default OR deleted_at IS NULL)
);
CREATE UNIQUE INDEX field_folders_one_default ON field_folders (sub_account_id, kind) WHERE is_default;

CREATE TABLE field_definitions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  type text NOT NULL CHECK (type IN ('text', 'long-text', 'number', 'money', 'date', 'checkbox', 'single-choice',
    'multiple-choice', 'phone', 'email', 'link', 'file', 'calculated')),
  folder_id uuid NOT NULL,
  required boolean NOT NULL DEFAULT false,
  options jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(options) = 'array'),
  formula jsonb,
  condition jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, id) REFERENCES custom_fields (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, folder_id) REFERENCES field_folders (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX field_definitions_one_key ON field_definitions (sub_account_id, account_id, kind, key) WHERE deleted_at IS NULL;

CREATE TABLE smart_lists (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  owner_id uuid NOT NULL,
  filter jsonb,
  columns jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(columns) = 'array'),
  sort jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sort) = 'array'),
  shared_user_ids uuid[] NOT NULL DEFAULT '{}',
  shared_sub_account boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, owner_id) REFERENCES users (account_id, id)
);
CREATE UNIQUE INDEX smart_lists_one_name ON smart_lists (sub_account_id, owner_id, kind, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE record_notes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) <= 50000),
  mention_ids uuid[] NOT NULL DEFAULT '{}',
  created_by_kind text NOT NULL CHECK (created_by_kind <> ''),
  created_by_id text NOT NULL CHECK (created_by_id <> ''),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE record_note_records (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  note_id uuid NOT NULL,
  record_id uuid NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, note_id, record_id),
  FOREIGN KEY (sub_account_id, account_id, note_id) REFERENCES record_notes (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX record_note_records_by_record ON record_note_records (sub_account_id, record_id, note_id);

CREATE TABLE record_file_folders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  record_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  parent_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, parent_id) REFERENCES record_file_folders (sub_account_id, account_id, id)
);

CREATE TABLE record_files (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  record_id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 255),
  content_type text NOT NULL,
  size bigint NOT NULL CHECK (size >= 0),
  folder_id uuid,
  field_id uuid,
  note_id uuid,
  storage_key text NOT NULL,
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, folder_id) REFERENCES record_file_folders (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, field_id) REFERENCES custom_fields (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, note_id) REFERENCES record_notes (sub_account_id, account_id, id)
);
CREATE INDEX record_files_by_record ON record_files (sub_account_id, record_id, created_at);

CREATE TABLE record_file_blobs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  storage_key text NOT NULL,
  content bytea NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, storage_key),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE link_labels (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  other_name text NOT NULL CHECK (btrim(other_name) <> ''),
  from_kind text NOT NULL,
  to_kind text NOT NULL,
  from_many boolean NOT NULL DEFAULT true,
  to_many boolean NOT NULL DEFAULT true,
  automatic boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX link_labels_one_name ON link_labels (sub_account_id, from_kind, to_kind, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE record_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  from_id uuid NOT NULL,
  to_id uuid NOT NULL,
  label_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, from_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, to_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, label_id) REFERENCES link_labels (sub_account_id, account_id, id),
  CHECK (from_id <> to_id)
);
CREATE INDEX record_links_from ON record_links (sub_account_id, from_id) WHERE deleted_at IS NULL;
CREATE INDEX record_links_to ON record_links (sub_account_id, to_id) WHERE deleted_at IS NULL;

CREATE TABLE conversation_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_ids uuid[],
  record_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id)
);

CREATE TABLE bulk_jobs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL,
  action jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'finished', 'cancelled')),
  total integer NOT NULL CHECK (total >= 0),
  batch_size integer CHECK (batch_size > 0),
  every_minutes integer CHECK (every_minutes > 0),
  next_batch_at timestamptz,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  on_behalf_of text,
  permission_version bigint NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX bulk_jobs_open ON bulk_jobs (sub_account_id, created_at) WHERE status IN ('queued', 'running', 'waiting');

CREATE TABLE bulk_job_items (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  job_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  record_id uuid NOT NULL,
  outcome text NOT NULL DEFAULT 'not-started' CHECK (outcome IN ('done', 'skipped', 'failed', 'not-started', 'conflict')),
  reason text,
  PRIMARY KEY (sub_account_id, account_id, job_id, position),
  FOREIGN KEY (sub_account_id, account_id, job_id) REFERENCES bulk_jobs (sub_account_id, account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'record_state', 'record_followers', 'tags', 'record_tags', 'field_folders', 'field_definitions', 'smart_lists',
    'record_notes', 'record_note_records', 'record_file_folders', 'record_files', 'record_file_blobs', 'link_labels',
    'record_links', 'conversation_links', 'bulk_jobs', 'bulk_job_items'
  ] LOOP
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

GRANT SELECT, INSERT, UPDATE ON record_state, tags, field_folders, field_definitions, smart_lists, record_notes,
  record_file_folders, record_files, record_file_blobs, link_labels, record_links, conversation_links, bulk_jobs,
  bulk_job_items TO mados_app;
GRANT SELECT, INSERT, DELETE ON record_followers, record_tags, record_note_records TO mados_app;
