-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.client_settings', 'moves', 'The Sub-account''s own settings row, made with it, goes with it.'),
  ('public.checklist_progress', 'moves', 'Its staff''s checklist progress in the Sub-account goes with them.'),
  ('public.plan_signups', 'stays', 'A sign-up for the old Account''s Client plan is that Account''s sale and stays in its books.');
