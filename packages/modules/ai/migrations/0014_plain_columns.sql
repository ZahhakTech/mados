-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.ai_items', 'secret_hash', 'The hash of the one-time code that links a number to the in-app assistant, compared with the hash of the code texted back; the code itself is never stored.');
