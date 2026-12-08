-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE identity.refresh_chains ADD COLUMN answer_sealed text;

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('identity.refresh_chains', 'answer_sealed', 'The token answer a chain''s last renewal gave its client, sealed with AES-256-GCM under the sign-in service''s seal key, never in the clear.', true);
