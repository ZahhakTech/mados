-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE email_ab_tests (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  job_a uuid NOT NULL,
  job_b uuid NOT NULL,
  version_a integer,
  version_b integer,
  remainder uuid[] NOT NULL DEFAULT '{}',
  judge_by text NOT NULL CHECK (judge_by IN ('opens', 'clicks')),
  decide_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'testing' CHECK (status IN ('testing', 'decided', 'cancelled', 'failed')),
  winner text CHECK (winner IN ('a', 'b')),
  rate_a numeric(6, 5),
  rate_b numeric(6, 5),
  decided_at timestamptz,
  remainder_job uuid,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, campaign_id),
  FOREIGN KEY (sub_account_id, account_id, campaign_id) REFERENCES campaigns (sub_account_id, account_id, id)
);
CREATE INDEX email_ab_tests_due ON email_ab_tests (sub_account_id, account_id, status, decide_at);

ALTER TABLE email_ab_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_ab_tests FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON email_ab_tests TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON email_ab_tests TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON email_ab_tests TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('email-campaigns.ab-test.decide', 'An email Campaign''s A/B test decided after its wait, the winner sent to the rest.', '{email-campaigns.schedule}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.email_ab_tests', 'moves', 'The Sub-account''s email Campaigns'' tests go with them.');
