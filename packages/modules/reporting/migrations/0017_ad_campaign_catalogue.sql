-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO metric_facts (sub_account_id, account_id, metric, id, at, dims, deleted)
SELECT sub_account_id, account_id, 'ad-campaign-catalogue', id::text, updated_at,
       jsonb_build_object('adAccountId', ad_account_id, 'adCampaignName', name, 'adCampaignRef', external_ref, 'catalogueVersion', version::text), deleted_at IS NOT NULL
  FROM ad_campaigns
UNION ALL
SELECT sub_account_id, account_id, 'ad-account-catalogue', id::text, connected_at,
       jsonb_build_object('network', network, 'catalogueVersion', version::text), false
  FROM ad_accounts
ON CONFLICT (sub_account_id, account_id, metric, id) DO NOTHING;
