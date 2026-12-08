-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX metric_facts_by_contact ON metric_facts (sub_account_id, account_id, contact_id, metric) WHERE contact_id IS NOT NULL;
