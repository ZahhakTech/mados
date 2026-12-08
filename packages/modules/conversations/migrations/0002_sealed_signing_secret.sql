-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE channel_providers ADD COLUMN signing_secret_id uuid;
ALTER TABLE channel_providers
  ADD CONSTRAINT channel_providers_signing_secret FOREIGN KEY (sub_account_id, account_id, signing_secret_id)
    REFERENCES secrets.secrets (sub_account_id, account_id, id);

INSERT INTO secrets.unsealed (relation, column_name, account_id, sub_account_id, row_id, purpose, plaintext)
  SELECT 'public.channel_providers', 'signing_secret_id', account_id, sub_account_id, id, 'conversations.channel-provider-signing', signing_secret
  FROM channel_providers;

ALTER TABLE channel_providers DROP COLUMN signing_secret;
ALTER TABLE channel_providers ADD CONSTRAINT channel_providers_signing_secret_kept CHECK (signing_secret_id IS NOT NULL) NOT VALID;
