-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bulk_selections RENAME TO asked_selections;
ALTER TABLE asked_selections RENAME COLUMN record_ids TO ids;
ALTER TABLE asked_selections ADD COLUMN tool text NOT NULL DEFAULT 'records.bulk.start';
ALTER TABLE asked_selections ALTER COLUMN tool DROP DEFAULT;
ALTER INDEX bulk_selections_by_approval RENAME TO asked_selections_by_approval;
ALTER TABLE asked_selections RENAME CONSTRAINT bulk_selections_pkey TO asked_selections_pkey;

DELETE FROM tenancy.move_rules WHERE relation = 'public.bulk_selections';
INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.asked_selections', 'dropped', 'What an agent''s call matched while it waits for a person names the Sub-account''s Records; the approval does not move with it.')
ON CONFLICT (relation) DO UPDATE SET rule = EXCLUDED.rule, why = EXCLUDED.why;
