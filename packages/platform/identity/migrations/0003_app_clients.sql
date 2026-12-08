-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE identity.clients DROP CONSTRAINT clients_surface_check;
ALTER TABLE identity.clients ADD CONSTRAINT clients_surface_check CHECK (surface IN ('web', 'cli', 'app'));

ALTER TABLE identity.clients DROP CONSTRAINT clients_pkey;
ALTER TABLE identity.clients ADD CONSTRAINT clients_pkey PRIMARY KEY (account_id, brand_id, host, surface, client_id);
CREATE UNIQUE INDEX clients_one_per_surface ON identity.clients (account_id, brand_id, host, surface) WHERE surface <> 'app';

ALTER TABLE identity.clients DROP CONSTRAINT clients_account_id_client_id_key;
CREATE UNIQUE INDEX clients_first_party_once ON identity.clients (account_id, client_id) WHERE surface <> 'app';
CREATE UNIQUE INDEX clients_once_per_host ON identity.clients (account_id, host, client_id);

UPDATE tenancy.purge_keeps SET rows = 'x.surface <> ''app''' WHERE relation = 'identity.clients';
