-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE companies (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'company' CHECK (kind = 'company'),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 300),
  domain text CHECK (domain = lower(domain) AND domain <> ''),
  phone text CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  email text CHECK (email = lower(email)),
  city text,
  address jsonb CHECK (address IS NULL OR jsonb_typeof(address) = 'object'),
  auto_created boolean NOT NULL DEFAULT false,
  trashed_with uuid[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id)
);
CREATE INDEX companies_by_domain ON companies (sub_account_id, domain);
CREATE INDEX companies_by_name ON companies (sub_account_id, lower(name));
CREATE INDEX companies_by_phone ON companies (sub_account_id, phone);
CREATE INDEX companies_by_city ON companies (sub_account_id, lower(city));

CREATE TABLE company_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  auto_link boolean NOT NULL DEFAULT false,
  link_label_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE company_duplicate_dismissals (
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

CREATE TABLE company_merge_previews (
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

CREATE TABLE company_imports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  file_name text NOT NULL,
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

CREATE TABLE company_exports (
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

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'companies', 'company_settings', 'company_duplicate_dismissals', 'company_merge_previews', 'company_imports', 'company_exports'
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

GRANT SELECT, INSERT, UPDATE ON companies, company_settings, company_duplicate_dismissals, company_merge_previews, company_imports, company_exports TO mados_app;
