-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.users FROM mados_app;
GRANT UPDATE (name) ON public.users TO mados_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.user_reach FROM mados_app;
