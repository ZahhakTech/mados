-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.invoices ADD COLUMN reminded_days int[] NOT NULL DEFAULT '{}';

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('payments.invoices.reminders.run', 'An unpaid invoice''s reminder, or its late fee, on the days the payment settings name.', '{payments.invoices.send}');
