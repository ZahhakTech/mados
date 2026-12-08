-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE plan_subscriptions ADD COLUMN restart_page_id text, ADD COLUMN restart_page_check_at timestamptz;
GRANT INSERT (restart_page_id, restart_page_check_at) ON plan_subscriptions TO mados_app;
