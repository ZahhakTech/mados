-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('payments.invoices.schedules.issue', 'A recurring invoice schedule''s next invoice: made, sent and, with a saved card, charged.', '{payments.invoices.schedules.create,payments.invoices.schedules.update}');

INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
SELECT s.sub_account_id, s.account_id, 'payments.invoice-schedule:' || s.id, 'payments.invoice-schedule-due', jsonb_build_object('scheduleId', s.id),
       (s.starts_on::timestamp AT TIME ZONE s.time_zone), 'payments.invoices.schedules.issue'
  FROM payments.schedules s
 WHERE s.deleted_at IS NULL
ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
