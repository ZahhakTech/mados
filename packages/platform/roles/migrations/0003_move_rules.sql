-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.roles', 'moves', 'The Sub-account''s own Roles go with it; move_accept refuses while its staff hold one of the Account''s.'),
  ('public.sub_account_user_roles', 'moves', 'Its own staff''s Roles go with them; move_accept takes Account staff out first.');
