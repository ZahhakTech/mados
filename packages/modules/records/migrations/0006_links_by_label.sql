-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX record_links_label_from ON record_links (sub_account_id, account_id, label_id, from_id) INCLUDE (to_id) WHERE deleted_at IS NULL;
CREATE INDEX record_links_label_to ON record_links (sub_account_id, account_id, label_id, to_id) INCLUDE (from_id) WHERE deleted_at IS NULL;
