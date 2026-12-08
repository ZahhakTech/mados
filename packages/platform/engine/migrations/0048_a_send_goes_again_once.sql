-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE engine.dispatch ADD COLUMN resends smallint NOT NULL DEFAULT 0 CHECK (resends >= 0);
