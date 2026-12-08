-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('sites.webinars.recordings.keep', 'A recorded webinar room that ended: its recording kept as a course video once the room service has written it.', '{sites.webinars.live.end,sites.webinars.recordings.keep}', '{}');
