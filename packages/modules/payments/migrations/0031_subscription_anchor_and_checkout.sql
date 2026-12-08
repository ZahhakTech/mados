-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.subscriptions ADD COLUMN period_anchor timestamptz, ADD COLUMN checkout_id uuid;
GRANT INSERT (period_anchor, checkout_id), UPDATE (period_anchor) ON payments.subscriptions TO mados_app;
CREATE INDEX subscriptions_by_checkout ON payments.subscriptions (sub_account_id, checkout_id) WHERE checkout_id IS NOT NULL;

UPDATE engine.due_tools
   SET planned_by = '{payments.subscriptions.create,payments.subscriptions.update,payments.subscriptions.pause,payments.subscriptions.cancel,payments.subscriptions.move,payments.subscriptions.retry,payments.checkouts.complete}'
 WHERE tool = 'payments.subscriptions.renew';
