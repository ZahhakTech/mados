-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE reputation_settings
  ADD COLUMN ai_mode text NOT NULL DEFAULT 'off' CHECK (ai_mode IN ('auto', 'suggest', 'off')),
  ADD COLUMN ai_wait integer NOT NULL DEFAULT 0 CHECK (ai_wait BETWEEN 0 AND 100000),
  ADD COLUMN ai_wait_unit text NOT NULL DEFAULT 'minutes' CHECK (ai_wait_unit IN ('minutes', 'hours', 'days')),
  ADD COLUMN ai_instructions text CHECK (ai_instructions IS NULL OR char_length(ai_instructions) <= 500),
  ADD COLUMN spam_check boolean NOT NULL DEFAULT false,
  ADD COLUMN balancing boolean NOT NULL DEFAULT true,
  ADD COLUMN primary_source_id uuid,
  ADD COLUMN custom_link text CHECK (custom_link IS NULL OR custom_link ~ '^https?://'),
  ADD COLUMN request_channels jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(request_channels) = 'object'),
  ADD COLUMN platforms text[] NOT NULL DEFAULT '{}',
  ADD COLUMN reviews_summary_on boolean NOT NULL DEFAULT false,
  ADD COLUMN reviews_summary text CHECK (reviews_summary IS NULL OR char_length(reviews_summary) <= 2000),
  ADD COLUMN reviews_summary_at timestamptz,
  ADD COLUMN reviews_summary_count integer;

ALTER TABLE reviews
  ADD COLUMN spam boolean NOT NULL DEFAULT false,
  ADD COLUMN spam_reason text,
  ADD COLUMN platform text CHECK (platform IS NULL OR (btrim(platform) <> '' AND char_length(platform) <= 60)),
  ADD COLUMN photo_media_id uuid,
  ADD COLUMN photo_url text CHECK (photo_url IS NULL OR photo_url ~ '^https?://');

ALTER TABLE review_requests
  ADD COLUMN link_url text CHECK (link_url IS NULL OR link_url ~ '^https?://'),
  ADD COLUMN collector_id uuid,
  ADD COLUMN words text,
  ADD COLUMN purpose text,
  ADD COLUMN repeats integer NOT NULL DEFAULT 0 CHECK (repeats >= 0),
  ADD COLUMN next_repeat_at timestamptz;

CREATE TABLE review_qr_codes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  source_id uuid,
  link_id uuid NOT NULL,
  qr_url text NOT NULL CHECK (qr_url ~ '^https?://'),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, source_id) REFERENCES review_sources (sub_account_id, account_id, id)
);

CREATE TABLE reputation_layouts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  sections text[] NOT NULL DEFAULT '{}',
  hidden text[] NOT NULL DEFAULT '{}',
  get_started_skipped boolean NOT NULL DEFAULT false,
  video_get_started_skipped boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, user_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['review_qr_codes', 'reputation_layouts'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON review_qr_codes, reputation_layouts TO mados_app;

INSERT INTO engine.due_tools (tool, why, planned_by) VALUES
  ('reviews.ai.respond', 'Reviews AI drafts or posts a reply to a new review once the settings'' wait is over, charged to the Wallet as AI.', '{review-sources.connect}'),
  ('review-requests.repeat', 'A review request''s next reminder, sent until it is clicked, a review comes in or the tries run out.', '{review-requests.send}');

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.review_qr_codes', 'moves', 'The Sub-account''s review QR codes go with it.'),
  ('public.reputation_layouts', 'moves', 'Each User''s layout of the Sub-account''s Reputation pages goes with it.');
