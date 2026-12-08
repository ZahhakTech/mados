-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_agent_caps (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  daily_cap_micros bigint CHECK (daily_cap_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, agent_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
ALTER TABLE ai_agent_caps ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_agent_caps FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON ai_agent_caps TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON ai_agent_caps TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON ai_agent_caps TO mados_app;

CREATE INDEX ai_calls_by_agent ON ai_calls (sub_account_id, agent_id, at) WHERE agent_id IS NOT NULL;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_agent_caps', 'moves', 'An agent''s cap goes with the Sub-account and its agents.');
