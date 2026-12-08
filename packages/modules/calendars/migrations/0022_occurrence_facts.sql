-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none the column is new and defaulted, and the release before neither writes nor reads it
ALTER TABLE bookings ADD COLUMN occurrence_facts boolean NOT NULL DEFAULT false;
