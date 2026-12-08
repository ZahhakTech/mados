-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.products ADD COLUMN details jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(details) = 'object');

ALTER TABLE payments.subscriptions ADD COLUMN starts_at timestamptz;
GRANT INSERT (starts_at) ON payments.subscriptions TO mados_app;
