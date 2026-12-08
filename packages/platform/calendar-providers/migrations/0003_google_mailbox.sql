-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE calendar_providers.sign_ins ADD COLUMN google_mailbox_id uuid CHECK (google_mailbox_id IS NULL OR (provider IN ('google', 'google-meet') AND token_id IS NULL));
