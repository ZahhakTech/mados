-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE ai_items DROP CONSTRAINT ai_items_pkey;
ALTER TABLE ai_items ADD PRIMARY KEY (account_id, id);
ALTER TABLE ai_items ALTER COLUMN sub_account_id DROP NOT NULL;
DROP INDEX ai_items_names;
CREATE UNIQUE INDEX ai_items_names ON ai_items (account_id, sub_account_id, kind, coalesce(user_id::text, ''), lower(name)) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL AND name IS NOT NULL;
CREATE INDEX ai_items_at_account ON ai_items (account_id, kind, user_id, created_at) WHERE sub_account_id IS NULL;

ALTER TABLE ai_calls DROP CONSTRAINT ai_calls_pkey;
ALTER TABLE ai_calls ADD PRIMARY KEY (account_id, id);
ALTER TABLE ai_calls ALTER COLUMN sub_account_id DROP NOT NULL;
CREATE INDEX ai_calls_at_account ON ai_calls (account_id, turn_key) WHERE sub_account_id IS NULL;

DROP POLICY app_in_scope ON ai_items;
CREATE POLICY app_in_scope ON ai_items TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));

DROP POLICY app_in_scope ON ai_calls;
CREATE POLICY app_in_scope ON ai_calls TO mados_app
  USING (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)))
  WITH CHECK (account_id = tenancy.account_id() AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL)));
