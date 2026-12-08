-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE client_settings ADD COLUMN contact jsonb CHECK (contact IS NULL OR jsonb_typeof(contact) = 'object');
GRANT UPDATE (contact) ON client_settings TO mados_app;
