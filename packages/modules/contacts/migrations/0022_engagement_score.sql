-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE contact_scores (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  score integer NOT NULL DEFAULT 0 CHECK (score BETWEEN -1000000 AND 1000000),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  PRIMARY KEY (sub_account_id, account_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX contact_scores_by_score ON contact_scores (sub_account_id, score);
ALTER TABLE contact_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_scores FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_scores TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_scores TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON contact_scores TO mados_app;

CREATE TABLE contact_score_rules (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  rules jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(rules) = 'array'),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  PRIMARY KEY (sub_account_id, account_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
ALTER TABLE contact_score_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_score_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_score_rules TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_score_rules TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON contact_score_rules TO mados_app;

CREATE TABLE contact_score_events (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  event_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  points integer NOT NULL,
  counted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, event_id, rule_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX contact_score_events_by_contact ON contact_score_events (sub_account_id, account_id, contact_id, rule_id, counted_at);
ALTER TABLE contact_score_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE contact_score_events FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON contact_score_events TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON contact_score_events TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON contact_score_events TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.contact_scores', 'moves', 'Its Contacts'' engagement scores go with them.'),
  ('public.contact_score_rules', 'moves', 'The Sub-account''s scoring rules go with its Contacts.'),
  ('public.contact_score_events', 'moves', 'What the Sub-account''s scoring rules counted goes with its Contacts.');

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('contacts.engagement-score.apply', 'A Sub-account''s scoring rule counting an event for a Contact, as the workflows'' trigger path hands it on.',
   '{contacts.engagement-score.rules.set}');
