-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE brand_settings ADD COLUMN terms_url text, ADD COLUMN privacy_url text;

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('public.brand_settings', 'terms_url', 'A Brand''s public terms of service page.', false),
  ('public.brand_settings', 'privacy_url', 'A Brand''s public privacy policy page.', false);
