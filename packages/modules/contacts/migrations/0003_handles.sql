-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE contacts ADD COLUMN handles jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(handles) = 'array');

ALTER TABLE contact_values DROP CONSTRAINT contact_values_kind_check;
ALTER TABLE contact_values ADD CONSTRAINT contact_values_kind_check CHECK (kind IN ('email', 'phone', 'handle'));
