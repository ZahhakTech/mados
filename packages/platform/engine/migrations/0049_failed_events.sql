-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.failed_event (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  event_id uuid NOT NULL,
  type text NOT NULL,
  tool text NOT NULL,
  tries integer NOT NULL CHECK (tries > 0),
  error jsonb NOT NULL,
  first_failed_at timestamptz NOT NULL,
  given_up_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, event_id)
);
CREATE INDEX failed_event_by_account ON engine.failed_event (account_id, given_up_at DESC);
ALTER TABLE engine.failed_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.failed_event FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.failed_event TO mados_migrator USING (true) WITH CHECK (true);
