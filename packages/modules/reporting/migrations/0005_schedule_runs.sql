-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('reports.schedules.run', 'A report schedule''s run: its report emailed as a PDF to its recipients.', '{reports.schedules.create,reports.schedules.update}');

INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
SELECT s.sub_account_id, s.account_id, 'reports.schedule-run:' || s.id, 'reports.schedule-due', jsonb_build_object('scheduleId', s.id),
       s.next_run_at, 'reports.schedules.run'
  FROM public.report_schedules s
 WHERE s.sub_account_id IS NOT NULL AND s.status = 'active' AND s.next_run_at IS NOT NULL AND s.deleted_at IS NULL
ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
