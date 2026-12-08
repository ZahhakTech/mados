-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE help_centres (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  public boolean NOT NULL DEFAULT true,
  slug text NOT NULL CHECK (slug ~ '^help-[a-z0-9]{16,40}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id),
  UNIQUE (slug),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE help_articles (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  body_text text NOT NULL DEFAULT '',
  category text CHECK (category IS NULL OR btrim(category) <> ''),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  slug text CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,120}$'),
  published_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  search tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', title), 'A') || setweight(to_tsvector('english', body_text), 'B')) STORED,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, slug),
  CHECK (status = 'draft' OR btrim(title) <> '')
);
CREATE INDEX help_articles_live ON help_articles (sub_account_id, status, created_at) WHERE deleted_at IS NULL;
CREATE INDEX help_articles_search ON help_articles USING gin (search);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['help_centres', 'help_articles'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON help_centres, help_articles TO mados_app;

CREATE FUNCTION helpdesk_centre_for(p_sub uuid, p_account uuid, p_name text) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_slug text := 'help-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 24);
BEGIN
  IF EXISTS (SELECT 1 FROM help_centres WHERE sub_account_id = p_sub AND account_id = p_account) THEN
    RETURN;
  END IF;
  INSERT INTO help_centres (sub_account_id, account_id, id, name, slug)
    VALUES (p_sub, p_account, gen_random_uuid(), coalesce(nullif(btrim(p_name), ''), 'Help centre'), v_slug);
  INSERT INTO tenancy.public_tokens (sub_account_id, account_id, kind, token_sha256)
    VALUES (p_sub, p_account, 'helpdesk.centre', tenancy.public_token_sha256(v_slug));
END
$$;
REVOKE ALL ON FUNCTION helpdesk_centre_for(uuid, uuid, text) FROM PUBLIC;

CREATE FUNCTION helpdesk_sub_account_made() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
BEGIN
  PERFORM helpdesk_centre_for(NEW.id, NEW.account_id, NEW.name);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION helpdesk_sub_account_made() FROM PUBLIC;

CREATE TRIGGER helpdesk_centre AFTER INSERT ON sub_accounts FOR EACH ROW EXECUTE FUNCTION helpdesk_sub_account_made();

SELECT helpdesk_centre_for(s.id, s.account_id, s.name) FROM sub_accounts s;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.help_centres', 'moves', 'The Sub-account''s help centre goes with it.'),
  ('public.help_articles', 'moves', 'The Sub-account''s help articles go with it.');
