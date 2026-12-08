-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE twilio.numbers ADD COLUMN bought_at timestamptz, ADD COLUMN held_at timestamptz;
CREATE INDEX numbers_unheld ON twilio.numbers (bought_at) WHERE bought_at IS NOT NULL AND held_at IS NULL AND number_sid IS NOT NULL;
