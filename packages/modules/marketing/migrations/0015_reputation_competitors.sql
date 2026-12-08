-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE reputation_competitors (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  city text NOT NULL CHECK (length(city) BETWEEN 1 AND 200),
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  provider_ref text NOT NULL CHECK (length(provider_ref) BETWEEN 1 AND 500),
  found_name text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  rating numeric(3, 2) CHECK (rating IS NULL OR rating BETWEEN 0 AND 5),
  review_count integer NOT NULL DEFAULT 0 CHECK (review_count >= 0),
  read_at timestamptz,
  last_error text,
  added_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX reputation_competitors_listing ON reputation_competitors (sub_account_id, account_id, provider, provider_ref) WHERE deleted_at IS NULL;

ALTER TABLE reputation_competitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE reputation_competitors FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON reputation_competitors TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON reputation_competitors TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));

GRANT SELECT, INSERT, UPDATE ON reputation_competitors TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('reputation.competitors.refresh', 'The competitors'' public ratings and review counts read again each week, charged to the Wallet.', '{reputation.competitors.update}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.reputation_competitors', 'moves', 'The Sub-account''s compared competitors go with it.');
