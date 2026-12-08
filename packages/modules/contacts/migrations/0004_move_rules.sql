-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.contacts', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_values', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_settings', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_layouts', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_imports', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_exports', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_data_exports', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_duplicate_dismissals', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_erasures', 'moves', 'The Sub-account''s Contacts, their values, settings, layouts, imports, exports and erasures go with it.'),
  ('public.contact_merge_previews', 'dropped', 'A merge preview is made for one caller and kept briefly; one is made again in the new Account.');
