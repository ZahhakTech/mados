-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('memberships.live.recordings.keep', 'A recorded live session that ended: its recording kept as a video once the room service has written it.', '{memberships.live.end}', '{}');
