-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('client-plans.subscriptions.period-end', 'A Client plan''s trial goes past due, and a cancelled one ends, at its time when the payment provider has said nothing by then.',
   '{client-plans.subscriptions.period-end.plan,client-plans.cancel}', '{provider}');
