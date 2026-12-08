-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_domains ADD COLUMN warm_up_cap integer CHECK (warm_up_cap IS NULL OR warm_up_cap >= 0);
