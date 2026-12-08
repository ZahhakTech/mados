-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none widening the status check only lets one more status in, and every status the release before writes passes it as before

ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('scheduled', 'queued', 'sent', 'delivered', 'read', 'undelivered', 'failed', 'blocked', 'cancelled', 'received', 'complained'));
