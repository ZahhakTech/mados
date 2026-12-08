-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.brand_domains', 'token', 'The value the domain''s owner publishes in DNS to prove it; it is public by design.');
