-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.companies', 'moves', 'The Sub-account''s Companies, their settings, imports, exports and dismissed duplicates go with it.'),
  ('public.company_duplicate_dismissals', 'moves', 'The Sub-account''s Companies, their settings, imports, exports and dismissed duplicates go with it.'),
  ('public.company_exports', 'moves', 'The Sub-account''s Companies, their settings, imports, exports and dismissed duplicates go with it.'),
  ('public.company_imports', 'moves', 'The Sub-account''s Companies, their settings, imports, exports and dismissed duplicates go with it.'),
  ('public.company_settings', 'moves', 'The Sub-account''s Companies, their settings, imports, exports and dismissed duplicates go with it.'),
  ('public.company_merge_previews', 'dropped', 'A merge preview is made for one caller and kept briefly; one is made again in the new Account.');
