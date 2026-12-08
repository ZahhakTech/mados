-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('twilio.media', 'token_sha256', 'The SHA-256 hash of the random part of an outgoing MMS file''s link, compared with the hash of the one the carrier fetches; the link itself is never stored.');
