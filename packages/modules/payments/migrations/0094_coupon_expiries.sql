-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at)
SELECT c.sub_account_id, c.account_id, 'payments.coupon-expiry:' || c.id, 'payments.coupon.expired', 'coupon', c.id,
       jsonb_build_object('couponId', c.id, 'code', c.code, 'productIds', c.product_ids, 'endsAt', to_char(c.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
       greatest(c.ends_at + interval '1 millisecond', now() + interval '15 minutes')
  FROM payments.coupons c WHERE c.ends_at >= now() AND c.deleted_at IS NULL
ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
