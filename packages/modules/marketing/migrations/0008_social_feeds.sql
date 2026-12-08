-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE social_feeds (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  url text NOT NULL CHECK (url ~ '^https://'),
  title text NOT NULL DEFAULT '',
  account_ids uuid[] NOT NULL DEFAULT '{}',
  mode text NOT NULL DEFAULT 'draft' CHECK (mode IN ('draft', 'schedule')),
  format text NOT NULL DEFAULT '{{title}} {{link}}',
  slots jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(slots) = 'array'),
  time_zone text NOT NULL DEFAULT 'UTC',
  last_slot_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  checked_at timestamptz,
  failing_since timestamptz,
  last_error text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX social_feeds_url ON social_feeds (sub_account_id, account_id, url) WHERE deleted_at IS NULL;

CREATE TABLE social_feed_items (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  feed_id uuid NOT NULL,
  item_key text NOT NULL CHECK (btrim(item_key) <> ''),
  campaign_id uuid,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, feed_id, item_key),
  FOREIGN KEY (sub_account_id, account_id, feed_id) REFERENCES social_feeds (sub_account_id, account_id, id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['social_feeds', 'social_feed_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON social_feeds, social_feed_items TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('social.feeds.check', 'A linked RSS feed read again: each new item becomes a social post; a feed failing for a day goes to Needs attention.', '{social.feeds.create,social.feeds.update}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.social_feeds', 'moves', 'The Sub-account''s RSS feeds go with it.'),
  ('public.social_feed_items', 'moves', 'What each feed has shown goes with it.');
