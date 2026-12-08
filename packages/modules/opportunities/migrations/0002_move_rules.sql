-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.opportunities', 'moves', 'The Sub-account''s pipelines, Opportunities, cards, imports and settings go with it.'),
  ('public.opportunity_cards', 'moves', 'The Sub-account''s pipelines, Opportunities, cards, imports and settings go with it.'),
  ('public.opportunity_imports', 'moves', 'The Sub-account''s pipelines, Opportunities, cards, imports and settings go with it.'),
  ('public.opportunity_settings', 'moves', 'The Sub-account''s pipelines, Opportunities, cards, imports and settings go with it.'),
  ('public.pipelines', 'moves', 'The Sub-account''s pipelines, Opportunities, cards, imports and settings go with it.');
