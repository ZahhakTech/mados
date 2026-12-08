-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE wallet.auto_recharge ADD COLUMN stopped_for text CHECK (stopped_for IN ('limit', 'daily_limit', 'declined', 'no_card'));
ALTER TABLE wallet.auto_recharge ADD COLUMN stopped_at timestamptz;
ALTER TABLE wallet.auto_recharge ADD CONSTRAINT auto_recharge_stopped CHECK ((stopped_for IS NULL) = (stopped_at IS NULL));

CREATE INDEX topup_auto_charging ON wallet.topup (created_at) WHERE state = 'charging' AND op_key LIKE 'auto:%';
CREATE INDEX auto_recharge_on ON wallet.auto_recharge (account_id) WHERE is_on;
