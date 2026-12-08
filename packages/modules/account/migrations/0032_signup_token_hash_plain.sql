-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.account_signups', 'token_hash', 'SHA-256 of a single-use sign-up link token; the token itself is never stored.');
