-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE identity.refresh_chains
  ADD COLUMN previous_handle_sha256 text,
  ADD COLUMN spent_handles text[] NOT NULL DEFAULT '{}';
CREATE INDEX refresh_chains_by_previous_handle ON identity.refresh_chains (previous_handle_sha256) WHERE previous_handle_sha256 IS NOT NULL;
CREATE INDEX refresh_chains_by_spent_handle ON identity.refresh_chains USING gin (spent_handles) WHERE ended_at IS NULL;

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('identity.refresh_chains', 'previous_handle_sha256', 'The SHA-256 of the refresh handle the last renewal replaced; the handle itself is kept nowhere.', false),
  ('identity.refresh_chains', 'spent_handles', 'The SHA-256s of refresh handles the chain replaced, to tell a reuse; the handles themselves are kept nowhere.', false);
