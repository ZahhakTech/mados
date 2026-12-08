-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE slack_connections (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  workspace text NOT NULL CHECK (btrim(workspace) <> ''),
  channels jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(channels) = 'array'),
  status text NOT NULL CHECK (status IN ('connected', 'revoked', 'disconnected')),
  token text,
  connected_by uuid NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (account_id, connected_by) REFERENCES users (account_id, id),
  CHECK (status <> 'connected' OR token IS NOT NULL)
);

ALTER TABLE slack_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE slack_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON slack_connections TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON slack_connections TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON slack_connections TO mados_app;

CREATE TABLE slack_posts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  connection_id uuid NOT NULL,
  channel text NOT NULL,
  link text NOT NULL,
  posted_by_kind text NOT NULL,
  posted_by_id text NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, connection_id) REFERENCES slack_connections (sub_account_id, account_id, id)
);

ALTER TABLE slack_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE slack_posts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON slack_posts TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON slack_posts TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT ON slack_posts TO mados_app;
