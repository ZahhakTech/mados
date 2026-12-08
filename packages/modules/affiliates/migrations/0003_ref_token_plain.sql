-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.affiliates', 'ref_token', 'the public referral code in an affiliate''s shared links: it only attributes a visit or sale and grants no access');
