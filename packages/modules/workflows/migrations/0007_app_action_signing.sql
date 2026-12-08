-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE workflow_app_steps ADD COLUMN signing_secret_id uuid;
ALTER TABLE workflow_app_steps
  ADD CONSTRAINT workflow_app_steps_signing FOREIGN KEY (account_id, signing_secret_id) REFERENCES secrets.secrets (account_id, id),
  ADD CONSTRAINT workflow_app_steps_signing_place FOREIGN KEY (sub_account_id, account_id, signing_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id);
