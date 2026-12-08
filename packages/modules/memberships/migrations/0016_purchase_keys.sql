-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX membership_entitlements_source_ref ON membership_entitlements (sub_account_id, source_ref) WHERE source_ref IS NOT NULL AND ended_at IS NULL;
CREATE INDEX membership_entitlements_subscription ON membership_entitlements (sub_account_id, (surfaces ->> 'subscriptionId')) WHERE (surfaces ->> 'subscriptionId') IS NOT NULL AND ended_at IS NULL;
