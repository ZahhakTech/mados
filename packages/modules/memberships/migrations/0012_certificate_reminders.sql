-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('memberships.certificates.remind', 'A certificate that expires: its holder reminded once, before it does.', '{memberships.certificates.issue,memberships.progress.update,memberships.videos.events}', '{member}');
