-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX messages_inbound_by_contact ON messages (sub_account_id, account_id, contact_id, channel_account_id, created_at DESC)
  WHERE direction = 'inbound' AND deleted_at IS NULL;
