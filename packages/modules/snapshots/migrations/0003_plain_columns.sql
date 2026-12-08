-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.snapshot_share_links', 'token', 'A public link token: the share link''s address carries it, and the sharing Account hands that address out.'),
  ('public.snapshot_purchases', 'link_token', 'The public link token the purchase came through, as its address carried it.');
