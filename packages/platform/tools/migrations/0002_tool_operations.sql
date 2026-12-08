-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tool_operations (
  account_id uuid NOT NULL REFERENCES accounts (id),
  sub_account_id uuid,
  principal_kind text NOT NULL CHECK (principal_kind <> ''),
  principal_id text NOT NULL CHECK (principal_id <> ''),
  operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  tool text NOT NULL CHECK (tool <> ''),
  input_hash text NOT NULL CHECK (input_hash <> ''),
  state text NOT NULL CHECK (state IN ('running', 'done')),
  result jsonb,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  CONSTRAINT tool_operations_key UNIQUE NULLS NOT DISTINCT (account_id, sub_account_id, principal_kind, principal_id, operation_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX tool_operations_expiry ON tool_operations (expires_at);

ALTER TABLE tool_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tool_operations TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own_operations ON tool_operations TO mados_app
  USING (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND principal_kind = current_setting('tenancy.principal_kind', true)
    AND principal_id = current_setting('tenancy.principal_id', true))
  WITH CHECK (account_id = tenancy.account_id()
    AND (sub_account_id = ANY (tenancy.sub_account_ids()) OR (sub_account_id IS NULL AND tenancy.sub_account_id() IS NULL))
    AND principal_kind = current_setting('tenancy.principal_kind', true)
    AND principal_id = current_setting('tenancy.principal_id', true));
GRANT SELECT, INSERT, UPDATE ON tool_operations TO mados_app;
