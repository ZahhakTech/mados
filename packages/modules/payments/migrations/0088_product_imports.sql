-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE payments.product_imports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  file_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'finished')),
  rows integer NOT NULL CHECK (rows >= 0),
  added integer NOT NULL DEFAULT 0 CHECK (added >= 0),
  updated integer NOT NULL DEFAULT 0 CHECK (updated >= 0),
  rejected integer NOT NULL DEFAULT 0 CHECK (rejected >= 0),
  results jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(results) = 'array'),
  rejected_file_id uuid,
  entry_id uuid,
  created_by_kind text NOT NULL,
  created_by_id text NOT NULL,
  created_for uuid,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

ALTER TABLE payments.product_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments.product_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON payments.product_imports TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON payments.product_imports TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON payments.product_imports TO mados_app;
