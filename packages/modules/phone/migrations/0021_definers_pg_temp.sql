-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER FUNCTION phone.reaches(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION phone.carrier_account(uuid, text) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION phone.carrier_group(uuid) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION phone.move_number(uuid, uuid, jsonb) SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION phone.reach_number(uuid) SET search_path = pg_catalog, public, pg_temp;
