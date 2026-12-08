-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE asked_selections ADD COLUMN action text CHECK (action IS NULL OR (btrim(action) <> '' AND length(action) <= 500));
