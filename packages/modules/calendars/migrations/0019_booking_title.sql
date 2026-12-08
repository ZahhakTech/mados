-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none the column is new and nullable, and the release before neither writes nor reads it
ALTER TABLE bookings ADD COLUMN title text CHECK (title IS NULL OR (btrim(title) <> '' AND length(title) <= 200));
