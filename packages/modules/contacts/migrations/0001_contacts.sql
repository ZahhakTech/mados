-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE contacts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'contact' CHECK (kind = 'contact'),
  first_name text NOT NULL CHECK (btrim(first_name) <> '' AND char_length(first_name) <= 200),
  last_name text CHECK (char_length(last_name) <= 200),
  email text CHECK (email = lower(email)),
  phone text CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  emails jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(emails) = 'array'),
  phones jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(phones) = 'array'),
  type text NOT NULL DEFAULT 'lead' CHECK (type IN ('lead', 'customer')),
  city text,
  company_name text,
  date_of_birth date,
  photo_file_id uuid,
  address jsonb CHECK (address IS NULL OR jsonb_typeof(address) = 'object'),
  time_zone text,
  source text,
  dnd text[] NOT NULL DEFAULT '{}',
  erased_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id)
);
CREATE INDEX contacts_by_email ON contacts (sub_account_id, lower(email));
CREATE INDEX contacts_by_phone ON contacts (sub_account_id, phone);
CREATE INDEX contacts_by_last_name ON contacts (sub_account_id, lower(last_name));
CREATE INDEX contacts_by_first_name ON contacts (sub_account_id, lower(first_name));

CREATE TABLE contact_values (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email', 'phone')),
  value text NOT NULL CHECK (value <> ''),
  contact_id uuid NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, kind, value, contact_id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES contacts (sub_account_id, account_id, id)
);
CREATE INDEX contact_values_by_contact ON contact_values (sub_account_id, contact_id);

CREATE TABLE contact_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  duplicates text NOT NULL DEFAULT 'allowed' CHECK (duplicates IN ('allowed', 'not-allowed')),
  match_first text NOT NULL DEFAULT 'email' CHECK (match_first IN ('email', 'phone')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE contact_layouts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  folders jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(folders) = 'array'),
  field_keys jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(field_keys) = 'array'),
  saved boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, user_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE contact_duplicate_dismissals (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  first_id uuid NOT NULL,
  second_id uuid NOT NULL,
  dismissed_by_kind text NOT NULL,
  dismissed_by_id text NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, first_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, second_id) REFERENCES records (sub_account_id, account_id, id),
  CHECK (first_id < second_id)
);

CREATE TABLE contact_merge_previews (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  keep_id uuid NOT NULL,
  merge_id uuid NOT NULL,
  keep_version bigint NOT NULL,
  merge_version bigint NOT NULL,
  pick jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(pick) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, keep_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, merge_id) REFERENCES records (sub_account_id, account_id, id),
  CHECK (keep_id <> merge_id)
);

CREATE TABLE contact_imports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  file_name text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('add', 'update', 'add-update')),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  rows integer NOT NULL CHECK (rows >= 0),
  added integer NOT NULL DEFAULT 0,
  updated integer NOT NULL DEFAULT 0,
  rejected integer NOT NULL DEFAULT 0,
  rejected_file_id uuid,
  entry_id uuid,
  results jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(results) = 'array'),
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE contact_exports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  count integer NOT NULL CHECK (count >= 0),
  columns jsonb NOT NULL CHECK (jsonb_typeof(columns) = 'array'),
  selection jsonb NOT NULL,
  file_id uuid,
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE contact_erasures (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  object_ids uuid[] NOT NULL DEFAULT '{}',
  erased_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES contacts (sub_account_id, account_id, id)
);
CREATE INDEX contact_erasures_open ON contact_erasures (sub_account_id, erased_at) WHERE completed_at IS NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'contacts', 'contact_values', 'contact_settings', 'contact_layouts', 'contact_duplicate_dismissals',
    'contact_merge_previews', 'contact_imports', 'contact_exports', 'contact_erasures'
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

GRANT SELECT, INSERT, UPDATE ON contacts, contact_settings, contact_layouts, contact_duplicate_dismissals,
  contact_merge_previews, contact_imports, contact_exports, contact_erasures TO mados_app;
GRANT SELECT, INSERT, DELETE ON contact_values TO mados_app;
