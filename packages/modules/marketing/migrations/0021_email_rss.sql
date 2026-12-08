-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE email_rss_campaigns (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  feed_url text NOT NULL CHECK (feed_url ~ '^https://'),
  feed_title text NOT NULL DEFAULT '',
  template_id uuid NOT NULL,
  template_name text NOT NULL DEFAULT '',
  subject text NOT NULL DEFAULT '',
  from_address text,
  from_name text,
  audience jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(audience) = 'object'),
  purpose text NOT NULL DEFAULT 'marketing',
  mode text NOT NULL CHECK (mode IN ('digest', 'each')),
  every text NOT NULL CHECK (every IN ('day', 'week')),
  weekday smallint CHECK (weekday BETWEEN 0 AND 6),
  at_time text NOT NULL CHECK (at_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  time_zone text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'paused', 'waiting-approval')),
  scheduled_by jsonb,
  last_checked_at timestamptz,
  last_sent_at timestamptz,
  next_check_at timestamptz,
  failing_since timestamptz,
  last_error text,
  bulk_job_ids uuid[] NOT NULL DEFAULT '{}',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  CHECK ((every = 'week') = (weekday IS NOT NULL))
);

CREATE TABLE email_rss_items (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  item_key text NOT NULL CHECK (btrim(item_key) <> ''),
  bulk_job_id uuid,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, campaign_id, item_key),
  FOREIGN KEY (sub_account_id, account_id, campaign_id) REFERENCES email_rss_campaigns (sub_account_id, account_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['email_rss_campaigns', 'email_rss_items'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON email_rss_campaigns, email_rss_items TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('email-campaigns.rss.check', 'An RSS email Campaign''s feed checked at its scheduled time, its new items emailed to its audience.', '{email-campaigns.rss.create,email-campaigns.rss.update}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.email_rss_campaigns', 'moves', 'The Sub-account''s RSS email Campaigns go with it.'),
  ('public.email_rss_items', 'moves', 'The items each RSS email Campaign sent go with it.');
