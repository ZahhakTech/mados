-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE slack_connections ADD COLUMN token_secret_id uuid;
ALTER TABLE slack_connections
  ADD CONSTRAINT slack_connections_token_secret FOREIGN KEY (sub_account_id, account_id, token_secret_id)
    REFERENCES secrets.secrets (sub_account_id, account_id, id);

INSERT INTO secrets.unsealed (relation, column_name, account_id, sub_account_id, row_id, purpose, plaintext)
  SELECT 'public.slack_connections', 'token_secret_id', account_id, sub_account_id, id, 'integrations.slack-token', token
  FROM slack_connections WHERE token IS NOT NULL;

ALTER TABLE slack_connections DROP COLUMN token;
ALTER TABLE slack_connections
  ADD CONSTRAINT slack_connections_live_token CHECK (status <> 'connected' OR token_secret_id IS NOT NULL) NOT VALID;
