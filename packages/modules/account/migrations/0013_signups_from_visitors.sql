-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE plan_signups ADD COLUMN payment_account_id uuid, ADD COLUMN opened_from text;
CREATE UNIQUE INDEX plan_signups_checkout ON plan_signups (account_id, checkout_id);
CREATE INDEX plan_signups_recent ON plan_signups (account_id, created_at);
