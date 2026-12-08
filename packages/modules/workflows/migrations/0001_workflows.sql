-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE workflow_folders (
  account_id uuid NOT NULL,
  sub_account_id uuid,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  parent_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, parent_id) REFERENCES workflow_folders (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX workflow_folders_by_parent ON workflow_folders (sub_account_id, account_id, parent_id) WHERE deleted_at IS NULL;

CREATE TABLE workflows (
  account_id uuid NOT NULL,
  sub_account_id uuid,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  type text NOT NULL CHECK (type = 'marketing' OR type ~ '^informational:[a-z0-9-]+$'),
  folder_id uuid,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'paused', 'unpublished')),
  live_version integer,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
  step_revisions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(step_revisions) = 'object'),
  bindings jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(bindings) = 'array'),
  notes jsonb NOT NULL DEFAULT '{"workflow": null, "steps": {}, "sticky": []}' CHECK (jsonb_typeof(notes) = 'object'),
  inbound jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(inbound) = 'object'),
  shared jsonb CHECK (shared IS NULL OR jsonb_typeof(shared) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, folder_id) REFERENCES workflow_folders (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX workflows_by_sub_account ON workflows (sub_account_id, account_id, created_at);
CREATE INDEX workflows_by_folder ON workflows (sub_account_id, account_id, folder_id);

CREATE TABLE workflow_versions (
  account_id uuid NOT NULL,
  sub_account_id uuid,
  workflow_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  pins jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(pins) = 'array'),
  kind text NOT NULL CHECK (kind IN ('publish', 'rollback', 'ab-test-end', 'shared-push', 'undo')),
  copied_from integer,
  published_at timestamptz NOT NULL DEFAULT now(),
  published_by_kind text NOT NULL,
  published_by_id text NOT NULL,
  on_behalf_of uuid,
  publisher_role jsonb,
  PRIMARY KEY (account_id, workflow_id, number),
  FOREIGN KEY (account_id, workflow_id) REFERENCES workflows (account_id, id)
);

CREATE TABLE workflow_enrollments (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  version integer NOT NULL,
  record_kind text NOT NULL,
  record_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'finished', 'ended')),
  current_step_id text,
  waiting_on jsonb CHECK (waiting_on IS NULL OR jsonb_typeof(waiting_on) = 'object'),
  started_by jsonb NOT NULL CHECK (jsonb_typeof(started_by) = 'object'),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  end_reason text,
  ended_by jsonb,
  test boolean NOT NULL DEFAULT false,
  log jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(log) = 'array'),
  deleted_at timestamptz,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, workflow_id) REFERENCES workflows (account_id, id),
  FOREIGN KEY (account_id, workflow_id, version) REFERENCES workflow_versions (account_id, workflow_id, number),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX workflow_enrollments_by_workflow ON workflow_enrollments (sub_account_id, account_id, workflow_id, started_at DESC);
CREATE INDEX workflow_enrollments_by_record ON workflow_enrollments (sub_account_id, account_id, record_id);
CREATE UNIQUE INDEX workflow_enrollments_one_active ON workflow_enrollments (sub_account_id, account_id, workflow_id, record_id) WHERE status = 'active' AND NOT test AND deleted_at IS NULL;

CREATE TABLE workflow_test_runs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  record_id uuid NOT NULL,
  real boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'finished', 'waiting')),
  steps jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(steps) = 'array'),
  started_by_kind text NOT NULL,
  started_by_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (account_id, workflow_id) REFERENCES workflows (account_id, id),
  FOREIGN KEY (sub_account_id, account_id, record_id) REFERENCES records (sub_account_id, account_id, id)
);

CREATE TABLE workflow_credentials (
  account_id uuid NOT NULL,
  sub_account_id uuid,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  kind text NOT NULL CHECK (kind IN ('bearer', 'basic', 'header', 'oauth2')),
  secret bytea NOT NULL,
  refresh_url text,
  refresh_token bytea,
  expires_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE workflow_send_windows (
  account_id uuid NOT NULL,
  sub_account_id uuid,
  id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose = 'marketing' OR purpose ~ '^informational:[a-z0-9-]+$'),
  opens text CHECK (opens ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  closes text CHECK (closes ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  cap_per_day integer CHECK (cap_per_day > 0),
  locked boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  CHECK ((opens IS NULL) = (closes IS NULL))
);
CREATE UNIQUE INDEX workflow_send_windows_one ON workflow_send_windows (account_id, coalesce(sub_account_id, '00000000-0000-0000-0000-000000000000'::uuid), purpose);

CREATE TABLE workflow_approval_requests (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  enrollment_id uuid NOT NULL,
  step_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting', 'approved', 'rejected', 'expired')),
  approver_ids uuid[] NOT NULL,
  subject text NOT NULL,
  decided_by jsonb,
  comment text,
  expires_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, enrollment_id, step_id),
  FOREIGN KEY (account_id, workflow_id) REFERENCES workflows (account_id, id),
  FOREIGN KEY (sub_account_id, account_id, enrollment_id) REFERENCES workflow_enrollments (sub_account_id, account_id, id)
);

CREATE TABLE workflow_app_steps (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  app_id text NOT NULL,
  triggers jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(triggers) = 'array'),
  actions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(actions) = 'array'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, app_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'workflow_folders', 'workflows', 'workflow_versions', 'workflow_enrollments', 'workflow_test_runs', 'workflow_credentials',
    'workflow_send_windows', 'workflow_approval_requests', 'workflow_app_steps'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['workflow_folders', 'workflows', 'workflow_versions', 'workflow_credentials'] LOOP
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND (
           sub_account_id = ANY (tenancy.sub_account_ids())
           OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
         WITH CHECK (account_id = tenancy.account_id() AND (
           sub_account_id = ANY (tenancy.sub_account_ids())
           OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))',
      t);
  END LOOP;
  CREATE POLICY app_in_scope ON workflow_send_windows TO mados_app
    USING (account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids())))
    WITH CHECK (account_id = tenancy.account_id() AND (
      sub_account_id = ANY (tenancy.sub_account_ids())
      OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));
  FOREACH t IN ARRAY ARRAY['workflow_enrollments', 'workflow_test_runs', 'workflow_approval_requests', 'workflow_app_steps'] LOOP
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON workflow_folders, workflows, workflow_versions, workflow_enrollments, workflow_test_runs, workflow_credentials,
  workflow_send_windows, workflow_approval_requests, workflow_app_steps TO mados_app;
