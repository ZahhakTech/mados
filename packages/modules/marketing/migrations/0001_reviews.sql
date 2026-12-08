-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE review_sources (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  site text NOT NULL CHECK (site ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  kind text NOT NULL CHECK (kind IN ('review-site', 'business-profile')),
  name text NOT NULL CHECK (btrim(name) <> ''),
  external_ref text NOT NULL CHECK (btrim(external_ref) <> ''),
  review_url text NOT NULL CHECK (review_url ~ '^https://'),
  report_url text CHECK (report_url IS NULL OR report_url ~ '^https://'),
  status text NOT NULL CHECK (status IN ('connected', 'needs-reconnect', 'disconnected')),
  status_reason text,
  token_secret_id uuid,
  own_credentials boolean NOT NULL DEFAULT false,
  share smallint NOT NULL DEFAULT 1 CHECK (share BETWEEN 0 AND 100),
  connected_by text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, site, external_ref),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, token_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id),
  CHECK (status <> 'connected' OR token_secret_id IS NOT NULL)
);

CREATE TABLE reviews (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  source_id uuid,
  site text NOT NULL CHECK (site ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  external_id text CHECK (external_id IS NULL OR btrim(external_id) <> ''),
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body text NOT NULL DEFAULT '',
  author text NOT NULL DEFAULT '',
  left_at timestamptz NOT NULL,
  edited_at timestamptz,
  removed_at timestamptz,
  contact_id uuid,
  request_id uuid,
  reply_body text,
  reply_at timestamptz,
  reply_by text,
  reply_draft text,
  report_status text NOT NULL DEFAULT 'none' CHECK (report_status IN ('none', 'reported', 'to-report-outside', 'reported-outside', 'removed', 'kept')),
  report_reason text,
  reported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, source_id, external_id),
  FOREIGN KEY (sub_account_id, account_id, source_id) REFERENCES review_sources (sub_account_id, account_id, id),
  CHECK ((source_id IS NULL) = (site = 'manual')),
  CHECK ((source_id IS NULL) = (external_id IS NULL)),
  CHECK (deleted_at IS NULL OR source_id IS NULL)
);
CREATE TABLE reputation_settings (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  notify_user_ids uuid[] NOT NULL DEFAULT '{}',
  request_channel text NOT NULL DEFAULT 'sms' CHECK (request_channel IN ('sms', 'email', 'whatsapp')),
  request_message text,
  request_subject text,
  cooldown_days smallint NOT NULL DEFAULT 30 CHECK (cooldown_days BETWEEN 0 AND 365),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE INDEX reviews_by_date ON reviews (sub_account_id, left_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX reviews_by_contact ON reviews (sub_account_id, contact_id) WHERE contact_id IS NOT NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['review_sources', 'reviews', 'reputation_settings'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON review_sources, reviews, reputation_settings TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('review-sources.sync', 'A connected review site''s reviews read again: new, edited and removed reviews.', '{review-sources.connect}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.review_sources', 'moves', 'The Sub-account''s connected review sites go with it.'),
  ('public.reviews', 'moves', 'The Sub-account''s reviews go with it.'),
  ('public.reputation_settings', 'moves', 'The Sub-account''s review settings go with it.');
