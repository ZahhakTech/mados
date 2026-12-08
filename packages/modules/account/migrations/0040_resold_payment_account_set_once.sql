-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE UPDATE ON resale_subscriptions FROM mados_app;
GRANT UPDATE (status, price, next_price, cancel_at, version) ON resale_subscriptions TO mados_app;
