-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE review_requests ADD COLUMN order_id uuid;
CREATE INDEX review_requests_by_order ON review_requests (sub_account_id, account_id, order_id) WHERE order_id IS NOT NULL;
