-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE opportunities ADD COLUMN source text CHECK (source IS NULL OR (btrim(source) <> '' AND char_length(source) <= 300));
