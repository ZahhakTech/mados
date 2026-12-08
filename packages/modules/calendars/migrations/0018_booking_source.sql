-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none both columns are new, the source nullable and the count defaulted, and the release before neither writes nor reads them
ALTER TABLE bookings ADD COLUMN source text CHECK (source IS NULL OR source ~ '^[a-z][a-z-]*$');
ALTER TABLE bookings ADD COLUMN reschedules integer NOT NULL DEFAULT 0 CHECK (reschedules >= 0);
