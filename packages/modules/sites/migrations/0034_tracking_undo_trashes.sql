-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE sites_tracking ADD COLUMN deleted_at timestamptz;
REVOKE DELETE ON sites_tracking FROM mados_app;
