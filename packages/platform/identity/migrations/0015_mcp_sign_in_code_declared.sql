-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('identity.mcp_sign_ins', 'code_sha256', 'The SHA-256 of the sign-in service''s long random code an assistant redeems once; the code itself is kept nowhere.', false);
