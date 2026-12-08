-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION recovery.marketing_paused() RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
  AS $$ SELECT engine.held_purposes() && ARRAY['marketing', '*'] $$;
REVOKE ALL ON FUNCTION recovery.marketing_paused() FROM PUBLIC;
