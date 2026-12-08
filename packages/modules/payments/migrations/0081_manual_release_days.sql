-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.settings ADD COLUMN manual_release_days integer NOT NULL DEFAULT 7 CHECK (manual_release_days BETWEEN 1 AND 365);

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('payments.orders.release-unpaid', 'An order placed to be paid by hand and still unpaid after the days the payment settings name gives back what it took.',
   '{payments.checkouts.complete,payments.manual-methods.update}', '{visitor,member}');
