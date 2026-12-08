-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE resale_subscriptions ADD COLUMN payment_account_id uuid;
COMMENT ON COLUMN resale_subscriptions.payment_account_id IS
  'The Payment account the subscription was sold through, which keeps it and takes its events; NULL for one made before migration 0039 (its Brand''s Payment account).';
