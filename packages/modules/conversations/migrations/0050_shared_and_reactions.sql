-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE messages ADD COLUMN shared jsonb;
ALTER TABLE messages ADD COLUMN reactions jsonb NOT NULL DEFAULT '[]';
ALTER TABLE messages ADD COLUMN edits jsonb NOT NULL DEFAULT '[]';
ALTER TABLE messages ADD COLUMN unsent_at timestamptz;

ALTER TABLE channel_handles ADD COLUMN replaces text;
ALTER TABLE channel_handles ADD COLUMN replaced_at timestamptz;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('conversations.contact-names.retry', 'Messenger or Instagram asked again for a Contact''s name after it did not answer.', '{conversations.contact-names.fill,conversations.contact-names.retry}');
