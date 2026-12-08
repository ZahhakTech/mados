-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN paid_up jsonb CHECK (paid_up IS NULL OR jsonb_typeof(paid_up) = 'object');
GRANT UPDATE (paid_up) ON payments.subscriptions TO mados_app;
