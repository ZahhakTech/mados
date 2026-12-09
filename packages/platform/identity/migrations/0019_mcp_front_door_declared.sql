-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('identity.front_tokens', 'token_sha256', 'The SHA-256 of an access or refresh token the MCP address issued; the token itself is kept nowhere.', false),
  ('identity.front_requests', 'code_sha256', 'The SHA-256 of the code the MCP address gives an assistant to redeem once; the code itself is kept nowhere.', false),
  ('identity.front_requests', 'code_challenge', 'The PKCE challenge an assistant sent: a hash of its verifier, which only the assistant holds.', false);
