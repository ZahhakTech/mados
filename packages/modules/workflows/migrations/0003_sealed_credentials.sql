-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE workflow_credentials ADD COLUMN secret_id uuid, ADD COLUMN refresh_token_id uuid;
ALTER TABLE workflow_credentials
  ADD CONSTRAINT workflow_credentials_secret FOREIGN KEY (account_id, secret_id) REFERENCES secrets.secrets (account_id, id),
  ADD CONSTRAINT workflow_credentials_secret_place FOREIGN KEY (sub_account_id, account_id, secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id),
  ADD CONSTRAINT workflow_credentials_refresh_token FOREIGN KEY (account_id, refresh_token_id) REFERENCES secrets.secrets (account_id, id),
  ADD CONSTRAINT workflow_credentials_refresh_token_place FOREIGN KEY (sub_account_id, account_id, refresh_token_id) REFERENCES secrets.secrets (sub_account_id, account_id, id);

UPDATE workflow_credentials SET deleted_at = coalesce(deleted_at, now());
ALTER TABLE workflow_credentials DROP COLUMN secret, DROP COLUMN refresh_token;
ALTER TABLE workflow_credentials ADD CONSTRAINT workflow_credentials_live_secret CHECK (deleted_at IS NOT NULL OR secret_id IS NOT NULL);
