-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ads ADD COLUMN publishing_at timestamptz;
ALTER TABLE ad_audiences ADD COLUMN sending_at timestamptz;
