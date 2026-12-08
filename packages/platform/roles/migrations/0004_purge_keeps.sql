-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('public.account_user_roles', 'x.built_in = ''owner''', 'The Account''s Owners, who still read the financial records that stay.');
