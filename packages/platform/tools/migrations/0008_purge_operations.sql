-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE tenancy.purge_keeps SET rows = 'x.state = ''running''',
  why = 'The purge''s own operation, still running: it expires as every operation does.'
 WHERE relation = 'public.tool_operations';
