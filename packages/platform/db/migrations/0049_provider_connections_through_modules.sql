-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE EXECUTE ON FUNCTION tenancy.provider_connection_add(uuid, text, text, uuid) FROM mados_app;
REVOKE EXECUTE ON FUNCTION tenancy.provider_connection_change(uuid, uuid) FROM mados_app;
