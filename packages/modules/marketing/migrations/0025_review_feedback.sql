-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE review_feedback (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  request_id uuid,
  contact_id uuid NOT NULL,
  body text NOT NULL,
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  rating smallint CHECK (rating BETWEEN 1 AND 5),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'delivered', 'failed')),
  message_id uuid,
  reason text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, request_id) REFERENCES review_requests (sub_account_id, account_id, id),
  CHECK (status = 'waiting' OR body = '')
);

CREATE INDEX review_feedback_contact ON review_feedback (sub_account_id, account_id, contact_id, body_sha256);

ALTER TABLE review_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_feedback FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON review_feedback TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON review_feedback TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON review_feedback TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.review_feedback', 'moves', 'The feedback its review page took goes with the Sub-account.');
