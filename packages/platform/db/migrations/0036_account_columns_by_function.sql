-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE UPDATE ON accounts FROM mados_app;
GRANT UPDATE (name) ON accounts TO mados_app;
