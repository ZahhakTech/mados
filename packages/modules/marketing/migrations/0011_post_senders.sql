-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE campaigns ADD COLUMN scheduled_by jsonb CHECK (scheduled_by IS NULL OR jsonb_typeof(scheduled_by) = 'object');
ALTER TABLE campaign_approvals ADD COLUMN requester jsonb CHECK (requester IS NULL OR jsonb_typeof(requester) = 'object');
ALTER TABLE social_queues ADD COLUMN scheduled_by jsonb CHECK (scheduled_by IS NULL OR jsonb_typeof(scheduled_by) = 'object');
ALTER TABLE social_feeds ADD COLUMN scheduled_by jsonb CHECK (scheduled_by IS NULL OR jsonb_typeof(scheduled_by) = 'object');
