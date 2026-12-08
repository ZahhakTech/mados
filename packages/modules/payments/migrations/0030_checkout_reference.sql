-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.checkouts ADD COLUMN reference jsonb CHECK (reference IS NULL OR jsonb_typeof(reference) = 'object');
ALTER TABLE payments.checkouts ADD COLUMN ships boolean NOT NULL DEFAULT true;
