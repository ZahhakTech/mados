-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('client-plans.seats.renew', 'A Client plan priced per seat renews for the seats in use then, at the payment provider too.',
   '{client-plans.provider-events.apply,client-plans.seats.plan}', '{provider}');
