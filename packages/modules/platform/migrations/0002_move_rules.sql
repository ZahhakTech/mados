-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.platform_objects', 'moves', 'The Sub-account''s own settings, custom values, Grants and keys go with it.'),
  ('public.platform_notifications', 'moves', 'Notifications about the Sub-account''s work go with it.'),
  ('public.platform_notification_reads', 'moves', 'Which of those Notifications were read.'),
  ('public.platform_inbox', 'moves', 'Events the Notifications consumer took for the Sub-account.'),
  ('public.platform_mail_log', 'moves', 'Notification emails sent about the Sub-account''s work.'),
  ('public.platform_attention', 'moves', 'Needs attention items raised in the Sub-account.');
