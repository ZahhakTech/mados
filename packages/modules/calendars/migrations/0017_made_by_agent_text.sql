-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none widening uuid to text; the release before writes uuids, which text holds
ALTER TABLE bookings ALTER COLUMN made_by_agent TYPE text USING made_by_agent::text;
