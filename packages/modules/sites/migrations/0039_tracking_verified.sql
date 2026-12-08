-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sites_tracking ADD COLUMN identify_generation integer NOT NULL DEFAULT 1 CHECK (identify_generation > 0);
ALTER TABLE sites_device_contacts ADD COLUMN verified boolean NOT NULL DEFAULT false;
ALTER TABLE sites_visits ADD COLUMN unverified boolean NOT NULL DEFAULT false;
