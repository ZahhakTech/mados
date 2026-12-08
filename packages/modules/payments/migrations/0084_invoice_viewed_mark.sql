-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.invoices ADD COLUMN last_viewed_event_at timestamptz;
GRANT UPDATE (last_viewed_event_at) ON payments.invoices TO mados_app;
