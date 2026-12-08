-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE shared_item_copies ADD CONSTRAINT shared_item_copies_one_per_object
  EXCLUDE USING btree (sub_account_id WITH =, account_id WITH =, object_id WITH =) WHERE (state <> 'unlinked')
  DEFERRABLE INITIALLY DEFERRED;
