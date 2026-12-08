-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('calendar_providers.sign_ins', 'code_sha256', 'The SHA-256 of a pending iCloud sign-in''s one-time code (24 random bytes, so its hash gives it away to no one); the code itself is never stored.', false);
