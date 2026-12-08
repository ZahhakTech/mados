-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bookings ADD COLUMN sync_claimed_until timestamptz;
ALTER TABLE bookings ADD COLUMN sync_attempts integer NOT NULL DEFAULT 0;
