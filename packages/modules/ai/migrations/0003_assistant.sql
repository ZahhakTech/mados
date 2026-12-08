-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_items (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9-]*$'),
  user_id uuid,
  parent_id uuid,
  name text CHECK (name IS NULL OR btrim(name) <> ''),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  secret_hash text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX ai_items_by_kind ON ai_items (sub_account_id, kind, user_id, created_at);
CREATE INDEX ai_items_by_parent ON ai_items (sub_account_id, parent_id, created_at) WHERE parent_id IS NOT NULL;
CREATE UNIQUE INDEX ai_items_names ON ai_items (sub_account_id, account_id, kind, coalesce(user_id::text, ''), lower(name))
  WHERE deleted_at IS NULL AND name IS NOT NULL;
CREATE UNIQUE INDEX ai_items_linked_numbers ON ai_items (sub_account_id, account_id, (data->>'phone'))
  WHERE kind = 'dispatch-link' AND deleted_at IS NULL AND data->>'status' = 'linked';

ALTER TABLE ai_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_items FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON ai_items TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON ai_items TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_items TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_items', 'moves', 'The assistant''s chats, skills, projects, memory and connections are the Sub-account''s own and go with it.');
