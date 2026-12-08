-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE bookings ADD COLUMN import_key text CHECK (import_key IS NULL OR (imported AND btrim(import_key) <> ''));
CREATE UNIQUE INDEX bookings_import_key ON bookings (sub_account_id, account_id, import_key) WHERE import_key IS NOT NULL AND status <> 'cancelled';
