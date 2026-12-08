-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP TABLE contact_export_selections;
DELETE FROM tenancy.move_rules WHERE relation = 'public.contact_export_selections';
