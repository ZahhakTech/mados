-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE report_metrics (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  kind text NOT NULL CHECK (kind IN ('count', 'sum', 'formula')),
  over text,
  field text,
  filter jsonb,
  date_by text,
  formula jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE report_dashboards (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  owner_id uuid,
  widgets jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(widgets) = 'array'),
  shares jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(shares) = 'array'),
  whole_sub_account text CHECK (whole_sub_account IN ('view', 'edit')),
  theme jsonb CHECK (theme IS NULL OR jsonb_typeof(theme) = 'object'),
  embeds jsonb NOT NULL DEFAULT '{"passIdentity": false, "hosts": []}' CHECK (jsonb_typeof(embeds) = 'object'),
  template_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, owner_id) REFERENCES users (account_id, id)
);

CREATE TABLE report_dashboard_prefs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid,
  dashboard_id uuid,
  pinned jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(pinned) = 'array'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, user_id) REFERENCES users (account_id, id)
);

CREATE TABLE report_templates (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  widgets jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(widgets) = 'array'),
  custom_metrics jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(custom_metrics) = 'array'),
  created_by uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id)
);

CREATE TABLE reports (
  account_id uuid NOT NULL REFERENCES accounts (id),
  sub_account_id uuid,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  owner_id uuid,
  sections jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sections) = 'array'),
  period jsonb NOT NULL CHECK (jsonb_typeof(period) = 'object'),
  compare boolean NOT NULL DEFAULT true,
  shares jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(shares) = 'array'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, owner_id) REFERENCES users (account_id, id)
);

CREATE TABLE report_schedules (
  account_id uuid NOT NULL REFERENCES accounts (id),
  sub_account_id uuid,
  id uuid NOT NULL,
  report_id uuid NOT NULL,
  rule jsonb NOT NULL CHECK (jsonb_typeof(rule) = 'object'),
  recipients jsonb NOT NULL CHECK (jsonb_typeof(recipients) = 'object'),
  clients jsonb CHECK (clients IS NULL OR jsonb_typeof(clients) = 'array'),
  status text NOT NULL CHECK (status IN ('active', 'paused', 'needs-owner', 'awaiting-approval')),
  requester_id uuid,
  unsubscribed jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(unsubscribed) = 'array'),
  next_run_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, report_id) REFERENCES reports (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, requester_id) REFERENCES users (account_id, id)
);

CREATE TABLE report_exports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  format text NOT NULL CHECK (format IN ('pdf', 'csv')),
  kind text NOT NULL CHECK (kind IN ('figures', 'records')),
  rows integer CHECK (rows IS NULL OR rows >= 0),
  file_id uuid NOT NULL,
  figures jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(figures) = 'array'),
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE metric_facts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  metric text NOT NULL,
  id text NOT NULL,
  at timestamptz NOT NULL,
  at_other timestamptz,
  value numeric NOT NULL DEFAULT 1,
  currency text,
  contact_id uuid,
  dims jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(dims) = 'object'),
  deleted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, metric, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX metric_facts_by_time ON metric_facts (sub_account_id, metric, at);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['report_metrics', 'report_dashboards', 'report_dashboard_prefs', 'report_exports', 'metric_facts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['reports', 'report_schedules'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id()
           AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
         WITH CHECK (account_id = tenancy.account_id()
           AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))',
      t);
  END LOOP;
END
$$;

ALTER TABLE report_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON report_templates TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_account ON report_templates TO mados_app
  USING (account_id = tenancy.account_id())
  WITH CHECK (account_id = tenancy.account_id());

GRANT SELECT, INSERT, UPDATE ON report_metrics, report_dashboards, report_dashboard_prefs, report_templates, reports, report_schedules,
  report_exports TO mados_app;
GRANT SELECT ON metric_facts TO mados_app;
