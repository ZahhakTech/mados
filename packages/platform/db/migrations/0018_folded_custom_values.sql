-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE custom_field_index
  ADD COLUMN value_folded text COLLATE "C" GENERATED ALWAYS AS (lower(value_text)) STORED;
CREATE INDEX custom_field_index_folded ON custom_field_index (sub_account_id, account_id, field_id, value_folded, record_id) WHERE value_folded IS NOT NULL;
