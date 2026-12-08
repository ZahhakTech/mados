-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE engine.event_retry (
  event_id uuid PRIMARY KEY,
  tries integer NOT NULL,
  first_failed_at timestamptz NOT NULL,
  run_at timestamptz NOT NULL
);
CREATE INDEX event_retry_due ON engine.event_retry (run_at);
ALTER TABLE engine.event_retry ENABLE ROW LEVEL SECURITY;
ALTER TABLE engine.event_retry FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON engine.event_retry TO mados_migrator USING (true) WITH CHECK (true);
