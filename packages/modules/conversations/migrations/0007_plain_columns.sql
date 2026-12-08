-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('public.live_chat_visitors', 'token_hash', 'The SHA-256 hash of a chat visitor''s session token, compared with the hash of the token a request brings; the token itself is never stored.');
