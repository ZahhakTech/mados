-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE report_settings (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  auto_create boolean NOT NULL DEFAULT false,
  requester_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  CHECK (id = account_id),
  FOREIGN KEY (account_id, requester_id) REFERENCES users (account_id, id)
);
ALTER TABLE report_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON report_settings TO mados_migrator USING (true) WITH CHECK (true);
SELECT tenancy.account_rows_policies('public.report_settings'::regclass, 'account_id = tenancy.account_id()', false);
GRANT SELECT, INSERT, UPDATE ON report_settings TO mados_app;

ALTER TABLE report_schedules ADD COLUMN auto boolean;
