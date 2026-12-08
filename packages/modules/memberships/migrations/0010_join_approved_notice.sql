-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('memberships.join-requests.tell', 'A Member whose request to join a group was approved: told once, by email.', '{memberships.join-requests.decide}', '{}');
