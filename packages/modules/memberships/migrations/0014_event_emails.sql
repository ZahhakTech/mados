-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('memberships.events.remind', 'An event''s next occurrence: its Members going who want reminders emailed a day before.', '{memberships.events.create,memberships.events.update,memberships.events.cancel}', '{}'),
  ('memberships.events.tell', 'An event or occurrence cancelled, or put back by undo: its Members going told by email.', '{memberships.events.cancel}', '{}');
