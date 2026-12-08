-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.card_links
  ADD COLUMN subscription_id uuid,
  ADD COLUMN subscription_change text CHECK (subscription_change IN ('move', 'card')),
  ADD CONSTRAINT card_links_subscription_change CHECK ((subscription_id IS NULL) = (subscription_change IS NULL));
