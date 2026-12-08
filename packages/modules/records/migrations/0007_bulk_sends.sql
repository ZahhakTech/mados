-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bulk_jobs DROP CONSTRAINT bulk_jobs_status_check;
ALTER TABLE bulk_jobs ADD CONSTRAINT bulk_jobs_status_check CHECK (status IN ('scheduled', 'queued', 'running', 'waiting', 'finished', 'cancelled'));
ALTER TABLE bulk_jobs
  ADD COLUMN start_at timestamptz,
  ADD COLUMN batch_at timestamptz,
  ADD COLUMN batch_left integer CHECK (batch_left >= 0),
  ADD COLUMN waiting_kind text CHECK (waiting_kind IN ('schedule', 'batch', 'wallet', 'cap', 'approval')),
  ADD COLUMN waiting_detail text,
  ADD COLUMN approval_id uuid,
  ADD COLUMN approval_ask jsonb,
  ADD COLUMN spend_approved boolean NOT NULL DEFAULT false;
DROP INDEX bulk_jobs_open;
CREATE INDEX bulk_jobs_open ON bulk_jobs (sub_account_id, created_at) WHERE status IN ('scheduled', 'queued', 'running', 'waiting');

ALTER TABLE bulk_job_items ADD COLUMN message_id uuid;
CREATE INDEX bulk_job_items_not_started ON bulk_job_items (sub_account_id, account_id, job_id, position) WHERE outcome = 'not-started';

CREATE TABLE bulk_selections (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  principal_kind text NOT NULL,
  principal_id text NOT NULL,
  ask_hash text NOT NULL,
  record_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX bulk_selections_asked ON bulk_selections (sub_account_id, account_id, principal_kind, principal_id, ask_hash) WHERE used_at IS NULL;

ALTER TABLE bulk_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE bulk_selections FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON bulk_selections TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON bulk_selections TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON bulk_selections TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.bulk_selections', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.');
