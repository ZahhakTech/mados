-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions
  ADD COLUMN scheduled_price_id uuid,
  ADD COLUMN scheduled_quantity int CHECK (scheduled_quantity IS NULL OR scheduled_quantity > 0);
GRANT INSERT (scheduled_price_id, scheduled_quantity), UPDATE (scheduled_price_id, scheduled_quantity) ON payments.subscriptions TO mados_app;
