-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.document_recipients ADD COLUMN sent_messages jsonb CHECK (sent_messages IS NULL OR jsonb_typeof(sent_messages) = 'object');
