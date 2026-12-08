-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE app_backend_rows ADD COLUMN client_sha256 text CHECK (client_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE app_backend_users ADD COLUMN client_sha256 text CHECK (client_sha256 ~ '^[0-9a-f]{64}$');
CREATE INDEX app_backend_rows_client ON app_backend_rows (sub_account_id, project_id, client_sha256, created_at DESC) WHERE client_sha256 IS NOT NULL;
CREATE INDEX app_backend_users_client ON app_backend_users (sub_account_id, project_id, client_sha256, created_at DESC) WHERE client_sha256 IS NOT NULL;
