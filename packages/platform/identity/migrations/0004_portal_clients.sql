-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE identity.clients DROP CONSTRAINT clients_surface_check;
ALTER TABLE identity.clients ADD CONSTRAINT clients_surface_check CHECK (surface IN ('web', 'cli', 'app', 'portal'));

UPDATE tenancy.purge_keeps SET rows = 'x.surface IN (''web'', ''cli'')' WHERE relation = 'identity.clients';
UPDATE tenancy.purge_keeps SET why = 'Where the Account''s Owners sign in: its app hosts'' first-party sign-in clients.' WHERE relation = 'identity.clients';
