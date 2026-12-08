-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE metric_facts ADD COLUMN on_date date;
ALTER TABLE metric_facts ALTER COLUMN at DROP NOT NULL;

UPDATE metric_facts SET on_date = (at AT TIME ZONE 'UTC')::date, at = NULL WHERE metric IN ('won', 'ad-spend');

ALTER TABLE metric_facts ADD CONSTRAINT metric_facts_at_or_date CHECK ((at IS NULL) <> (on_date IS NULL));
CREATE INDEX metric_facts_by_date ON metric_facts (sub_account_id, metric, on_date) WHERE on_date IS NOT NULL;
