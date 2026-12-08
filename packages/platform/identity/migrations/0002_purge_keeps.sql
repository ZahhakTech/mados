-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('identity.subjects', 'EXISTS (SELECT 1 FROM public.account_user_roles o WHERE o.account_id = x.account_id AND o.user_id = x.user_id AND o.built_in = ''owner'')',
   'The Account Owners'' sign-in, to read the financial records that stay.'),
  ('identity.clients', NULL, 'Where the Account''s Owners sign in: its app hosts'' sign-in clients.');
