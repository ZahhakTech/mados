-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.custom_object_fields', 'moves', 'The Sub-account''s custom objects, their fields and imports go with it.'),
  ('public.custom_object_imports', 'moves', 'The Sub-account''s custom objects, their fields and imports go with it.'),
  ('public.custom_objects', 'moves', 'The Sub-account''s custom objects, their fields and imports go with it.');
