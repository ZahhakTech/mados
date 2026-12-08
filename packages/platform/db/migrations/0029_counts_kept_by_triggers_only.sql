-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER FUNCTION tenancy.records_count_added() SECURITY DEFINER;
ALTER FUNCTION tenancy.records_count_changed() SECURITY DEFINER;
ALTER FUNCTION tenancy.records_count_removed() SECURITY DEFINER;
REVOKE ALL ON FUNCTION tenancy.records_count_added() FROM PUBLIC;
REVOKE ALL ON FUNCTION tenancy.records_count_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION tenancy.records_count_removed() FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON record_counts FROM mados_app;
