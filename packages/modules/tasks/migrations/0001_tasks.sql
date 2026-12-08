-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE task_statuses (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 100),
  done boolean NOT NULL,
  position integer NOT NULL DEFAULT 0,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX task_statuses_by_list ON task_statuses (sub_account_id, project_id, position) WHERE deleted_at IS NULL;

CREATE TABLE project_folders (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  parent_id uuid,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE projects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'project' CHECK (kind = 'project'),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 300),
  description text NOT NULL DEFAULT '',
  member_ids uuid[] NOT NULL DEFAULT '{}',
  start_on date,
  due_on date,
  record_id uuid,
  private boolean NOT NULL DEFAULT false,
  folder_id uuid,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id),
  CHECK (due_on IS NULL OR start_on IS NULL OR due_on >= start_on)
);
CREATE INDEX projects_by_record ON projects (sub_account_id, record_id) WHERE record_id IS NOT NULL;
CREATE INDEX projects_by_folder ON projects (sub_account_id, folder_id) WHERE folder_id IS NOT NULL;

CREATE TABLE tasks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'task' CHECK (kind = 'task'),
  title text NOT NULL CHECK (btrim(title) <> '' AND char_length(title) <= 500),
  description text NOT NULL DEFAULT '',
  assignee_ids uuid[] NOT NULL DEFAULT '{}',
  due_at timestamptz,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status_id uuid NOT NULL,
  done boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  completed_by uuid,
  project_id uuid,
  parent_id uuid,
  record_ids uuid[] NOT NULL DEFAULT '{}',
  reminders jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reminders) = 'array'),
  series_id uuid,
  waits_on uuid[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, kind, id) REFERENCES records (sub_account_id, account_id, kind, id)
);
CREATE INDEX tasks_by_project ON tasks (sub_account_id, project_id) WHERE project_id IS NOT NULL;
CREATE INDEX tasks_by_parent ON tasks (sub_account_id, parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX tasks_by_assignee ON tasks USING gin (assignee_ids);
CREATE INDEX tasks_by_due ON tasks (sub_account_id, due_at) WHERE due_at IS NOT NULL;
CREATE INDEX tasks_by_status ON tasks (sub_account_id, status_id);
CREATE INDEX tasks_waiting ON tasks USING gin (waits_on);

CREATE TABLE project_templates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 300),
  roles text[] NOT NULL DEFAULT '{}',
  tasks jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tasks) = 'array'),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE task_series (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> ''),
  description text NOT NULL DEFAULT '',
  assignee_ids uuid[] NOT NULL DEFAULT '{}',
  record_ids uuid[] NOT NULL DEFAULT '{}',
  project_id uuid,
  recurrence jsonb NOT NULL CHECK (jsonb_typeof(recurrence) = 'object'),
  ends_on date,
  active boolean NOT NULL DEFAULT true,
  next_at timestamptz,
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX task_series_due ON task_series (next_at) WHERE active AND deleted_at IS NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['task_statuses', 'project_folders', 'projects', 'tasks', 'project_templates', 'task_series'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON task_statuses, project_folders, projects, tasks, project_templates, task_series TO mados_app;
