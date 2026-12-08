-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE review_pages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^rv-[a-z0-9]{16,40}$'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  title text NOT NULL DEFAULT 'How did we do?' CHECK (btrim(title) <> ''),
  intro text NOT NULL DEFAULT '',
  ask_rating boolean NOT NULL DEFAULT false,
  feedback boolean NOT NULL DEFAULT true,
  published_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id),
  UNIQUE (slug),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE review_requests (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  source_id uuid,
  channel text NOT NULL CHECK (channel IN ('sms', 'email', 'whatsapp')),
  status text NOT NULL CHECK (status IN ('sent', 'blocked')),
  status_detail text,
  message_id uuid,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]{16,40}$'),
  requested_by text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  opened_at timestamptz,
  clicked_at timestamptz,
  clicked_source_id uuid,
  review_id uuid,
  feedback_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, slug),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, source_id) REFERENCES review_sources (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, clicked_source_id) REFERENCES review_sources (sub_account_id, account_id, id)
);
CREATE INDEX review_requests_by_contact ON review_requests (sub_account_id, contact_id, sent_at DESC);
CREATE INDEX review_requests_by_source ON review_requests (sub_account_id, source_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['review_pages', 'review_requests'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON review_pages, review_requests TO mados_app;

CREATE FUNCTION marketing_review_page_for(p_sub uuid, p_account uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_slug text := 'rv-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 24);
BEGIN
  IF EXISTS (SELECT 1 FROM public.review_pages WHERE sub_account_id = p_sub AND account_id = p_account) THEN
    RETURN;
  END IF;
  INSERT INTO public.review_pages (sub_account_id, account_id, id, slug) VALUES (p_sub, p_account, gen_random_uuid(), v_slug);
  INSERT INTO tenancy.public_tokens (sub_account_id, account_id, kind, token_sha256)
    VALUES (p_sub, p_account, 'marketing.review-page', tenancy.public_token_sha256(v_slug));
END
$$;
REVOKE ALL ON FUNCTION marketing_review_page_for(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION marketing_sub_account_made() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM public.marketing_review_page_for(NEW.id, NEW.account_id);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION marketing_sub_account_made() FROM PUBLIC;

CREATE TRIGGER marketing_review_page AFTER INSERT ON sub_accounts FOR EACH ROW EXECUTE FUNCTION marketing_sub_account_made();

SELECT marketing_review_page_for(s.id, s.account_id) FROM sub_accounts s;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.review_pages', 'moves', 'The Sub-account''s review page goes with it.'),
  ('public.review_requests', 'moves', 'The Sub-account''s review requests go with it.');
