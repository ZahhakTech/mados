-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_queues (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  account_ids uuid[] NOT NULL DEFAULT '{}',
  slots jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(slots) = 'array'),
  time_zone text NOT NULL DEFAULT 'UTC',
  posts jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(posts) = 'array'),
  recycle boolean NOT NULL DEFAULT false,
  next_index integer NOT NULL DEFAULT 0 CHECK (next_index >= 0),
  active boolean NOT NULL DEFAULT true,
  next_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX social_queues_name ON social_queues (sub_account_id, account_id, lower(name)) WHERE deleted_at IS NULL;

ALTER TABLE social_queues ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_queues FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON social_queues TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON social_queues TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON social_queues TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('social.queues.run', 'A category queue''s weekly slot: its next post is published to its accounts.', '{social.queues.create,social.queues.update}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_queues', 'moves', 'The Sub-account''s category queues go with it.');
