-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE workflow_inbound_requests (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  trigger_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'no-contact', 'rate-limited')),
  contact_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX workflow_inbound_requests_recent ON workflow_inbound_requests (sub_account_id, account_id, received_at);
CREATE INDEX workflow_inbound_requests_trigger ON workflow_inbound_requests (account_id, workflow_id, trigger_id, received_at);

ALTER TABLE workflow_inbound_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_inbound_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON workflow_inbound_requests TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON workflow_inbound_requests TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON workflow_inbound_requests TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.workflow_inbound_requests', 'dropped', 'A request log of addresses that change when the Sub-account moves.');
