-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions
  ADD COLUMN renewals int NOT NULL DEFAULT 0 CHECK (renewals >= 0),
  ADD COLUMN retry_count int NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  ADD COLUMN failed_at timestamptz,
  ADD COLUMN card_token text;

INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, data, run_at, tool)
SELECT s.sub_account_id, s.account_id, 'payments.subscription-renew:' || s.id, 'payments.subscription-due', jsonb_build_object('subscriptionId', s.id),
       s.current_period_end, 'payments.subscriptions.renew'
  FROM payments.subscriptions s
 WHERE s.status IN ('active', 'moving', 'past-due') AND s.deleted_at IS NULL
ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
