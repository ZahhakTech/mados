-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE marketplace_listings (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  live jsonb CHECK (live IS NULL OR jsonb_typeof(live) = 'object'),
  pending jsonb CHECK (pending IS NULL OR jsonb_typeof(pending) = 'object'),
  withdrawn boolean NOT NULL DEFAULT false,
  private_link_hash text CHECK (private_link_hash IS NULL OR private_link_hash ~ '^[0-9a-f]{64}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX marketplace_listings_by_id ON marketplace_listings (id);
CREATE INDEX marketplace_listings_by_place ON marketplace_listings (account_id, sub_account_id);

CREATE TABLE marketplace_decisions (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  listing_account_id uuid NOT NULL,
  listing_id uuid NOT NULL,
  n integer NOT NULL CHECK (n > 0),
  decision text NOT NULL CHECK (decision IN ('approve', 'reject', 'take-down')),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 2000),
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id)
);
CREATE INDEX marketplace_decisions_by_listing ON marketplace_decisions (listing_id, decided_at DESC);

CREATE TABLE marketplace_blocks (
  account_id uuid NOT NULL REFERENCES accounts (id),
  developer_app_id uuid NOT NULL,
  blocked boolean NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, developer_app_id)
);

CREATE TABLE marketplace_reviews (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id uuid NOT NULL,
  sub_account_id uuid,
  developer_app_id uuid NOT NULL,
  user_id uuid NOT NULL,
  stars smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  body text NOT NULL CHECK (char_length(body) <= 5000),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, developer_app_id, user_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX marketplace_reviews_by_app ON marketplace_reviews (developer_app_id, updated_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['marketplace_listings', 'marketplace_decisions', 'marketplace_blocks', 'marketplace_reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO mados_app', t);
  END LOOP;
END $$;

SELECT tenancy.account_rows_policies('public.marketplace_listings', 'account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids()))', true);
SELECT tenancy.account_rows_policies('public.marketplace_reviews', 'account_id = tenancy.account_id() AND (sub_account_id IS NULL OR sub_account_id = ANY (tenancy.sub_account_ids()))', true);
SELECT tenancy.account_rows_policies('public.marketplace_decisions', 'account_id = tenancy.account_id()', false);
SELECT tenancy.account_rows_policies('public.marketplace_blocks', 'account_id = tenancy.account_id()', false);

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.marketplace_listings', 'moves', 'The listing of a developer app the Sub-account made goes with it, as the app does.'),
  ('public.marketplace_reviews', 'moves', 'Reviews written from the Sub-account go with it.');
