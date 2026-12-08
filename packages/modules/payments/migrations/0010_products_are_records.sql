-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE records DROP CONSTRAINT records_kind_check;
ALTER TABLE records ADD CONSTRAINT records_kind_check CHECK (
  kind ~ '^(contact|company|opportunity|task|project|ticket|booking|product|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
);

ALTER TABLE custom_fields DROP CONSTRAINT custom_fields_kind_check;
ALTER TABLE custom_fields ADD CONSTRAINT custom_fields_kind_check CHECK (
  kind ~ '^(contact|company|opportunity|task|project|ticket|product|custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
);

INSERT INTO records (sub_account_id, account_id, kind, id, created_at, deleted_at)
SELECT p.sub_account_id, p.account_id, 'product', p.id, p.created_at, coalesce(p.trashed_at, p.deleted_at) FROM payments.products p
ON CONFLICT DO NOTHING;

INSERT INTO record_state (sub_account_id, account_id, record_id, kind)
SELECT p.sub_account_id, p.account_id, p.id, 'product' FROM payments.products p
ON CONFLICT DO NOTHING;
