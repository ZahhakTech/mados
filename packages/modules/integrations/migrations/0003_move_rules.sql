-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.slack_connections', 'moves', 'The Sub-account''s Slack workspaces and the posts made to them go with it.'),
  ('public.slack_posts', 'moves', 'The Sub-account''s Slack workspaces and the posts made to them go with it.');
