-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE report_schedule_runs (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  schedule_id uuid NOT NULL,
  parent_id uuid,
  due_at timestamptz NOT NULL,
  ran_at timestamptz NOT NULL DEFAULT now(),
  outcome text NOT NULL CHECK (outcome IN ('sent', 'skipped')),
  sent integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  reason text,
  PRIMARY KEY (sub_account_id, account_id, schedule_id, due_at),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX report_schedule_runs_by_parent ON report_schedule_runs (account_id, parent_id, due_at) WHERE parent_id IS NOT NULL;

ALTER TABLE report_schedule_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_schedule_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON report_schedule_runs TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON report_schedule_runs TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON report_schedule_runs TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.report_schedule_runs', 'moves', 'The Sub-account''s report schedules go with it, and so do their runs.');
