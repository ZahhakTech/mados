-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE opportunity_settings ADD COLUMN allow_different_owners boolean NOT NULL DEFAULT true;
ALTER TABLE opportunity_settings ADD COLUMN owner_follows_contact boolean NOT NULL DEFAULT false;
ALTER TABLE opportunity_settings ADD COLUMN contact_owner_follows boolean NOT NULL DEFAULT false;
