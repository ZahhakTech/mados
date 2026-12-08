-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.media_folders', 'moves', 'The Sub-account''s own folders go with it.'),
  ('public.media_files', 'moves', 'The Sub-account''s own files go with it.'),
  ('public.media_file_versions', 'moves', 'The versions of the files that move.');
