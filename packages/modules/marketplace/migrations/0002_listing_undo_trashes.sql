-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE marketplace_listings ADD COLUMN deleted_at timestamptz;
REVOKE DELETE ON marketplace_listings FROM mados_app;
