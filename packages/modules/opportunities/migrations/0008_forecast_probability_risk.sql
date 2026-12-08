-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE pipelines ADD COLUMN own_probability boolean NOT NULL DEFAULT false;
ALTER TABLE opportunities ADD COLUMN probability smallint CHECK (probability IS NULL OR probability BETWEEN 0 AND 100);
ALTER TABLE opportunity_settings ADD COLUMN at_risk jsonb CHECK (at_risk IS NULL OR jsonb_typeof(at_risk) = 'object');
