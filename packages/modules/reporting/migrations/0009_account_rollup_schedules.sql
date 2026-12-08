-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE report_schedules ADD COLUMN client_ids jsonb CHECK (client_ids IS NULL OR jsonb_typeof(client_ids) = 'array');

ALTER TABLE report_schedule_runs DROP CONSTRAINT report_schedule_runs_pkey;
ALTER TABLE report_schedule_runs ALTER COLUMN sub_account_id DROP NOT NULL;
ALTER TABLE report_schedule_runs ADD PRIMARY KEY (account_id, schedule_id, due_at);

DROP POLICY app_in_scope ON report_schedule_runs;
CREATE POLICY app_in_scope ON report_schedule_runs TO mados_app
  USING (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
  WITH CHECK (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('reports.schedules.rollup.run', 'An Account rollup schedule''s run: its report summed across the Sub-accounts its requester still reaches, emailed to its recipients.', '{reports.schedules.create,reports.schedules.update}');
