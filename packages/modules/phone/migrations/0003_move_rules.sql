-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('phone.objects', 'moves', 'The Sub-account''s own numbers, A2P registrations, calls and settings go with it.'),
  ('phone.verification_attempts', 'moves', 'Verification attempts of the Sub-account''s own numbers go with them.');
