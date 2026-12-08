-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE ai_knowledge_bases (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE ai_knowledge_sources (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  knowledge_base_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('document', 'text', 'qa', 'site', 'table')),
  name text NOT NULL,
  question text,
  answer text,
  file_name text,
  content_type text,
  body text NOT NULL DEFAULT '',
  site jsonb,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('processing', 'ready', 'failed')),
  status_detail text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, knowledge_base_id) REFERENCES ai_knowledge_bases (sub_account_id, account_id, id)
);
CREATE INDEX ai_knowledge_sources_by_base ON ai_knowledge_sources (sub_account_id, knowledge_base_id);

CREATE TABLE ai_knowledge_pages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  source_id uuid NOT NULL,
  url text NOT NULL,
  title text NOT NULL DEFAULT '',
  text text NOT NULL DEFAULT '',
  hash text NOT NULL DEFAULT '',
  excluded boolean NOT NULL DEFAULT false,
  edited boolean NOT NULL DEFAULT false,
  fetched_at timestamptz NOT NULL,
  removed_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, source_id) REFERENCES ai_knowledge_sources (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX ai_knowledge_pages_by_url ON ai_knowledge_pages (sub_account_id, source_id, url);

CREATE TABLE ai_knowledge_tables (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  knowledge_base_id uuid NOT NULL,
  source_id uuid NOT NULL,
  name text NOT NULL,
  columns jsonb NOT NULL,
  rows jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, source_id) REFERENCES ai_knowledge_sources (sub_account_id, account_id, id)
);

CREATE TABLE ai_knowledge_passages (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  knowledge_base_id uuid NOT NULL,
  source_id uuid NOT NULL,
  page_id uuid,
  title text NOT NULL,
  text text NOT NULL,
  embedding real[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, source_id) REFERENCES ai_knowledge_sources (sub_account_id, account_id, id)
);
CREATE INDEX ai_knowledge_passages_by_base ON ai_knowledge_passages (sub_account_id, knowledge_base_id);
CREATE INDEX ai_knowledge_passages_by_source ON ai_knowledge_passages (sub_account_id, source_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_knowledge_bases', 'ai_knowledge_sources', 'ai_knowledge_pages', 'ai_knowledge_tables', 'ai_knowledge_passages'] LOOP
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
GRANT SELECT, INSERT, UPDATE ON ai_knowledge_bases, ai_knowledge_sources, ai_knowledge_pages, ai_knowledge_tables TO mados_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_knowledge_passages TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.ai_knowledge_bases', 'moves', 'A knowledge base is the Sub-account''s own setup.'),
  ('public.ai_knowledge_sources', 'moves', 'Its sources go with it.'),
  ('public.ai_knowledge_pages', 'moves', 'Crawled pages go with their source.'),
  ('public.ai_knowledge_tables', 'moves', 'Tables go with their knowledge base.'),
  ('public.ai_knowledge_passages', 'moves', 'Passages and their embeddings go with their sources.');
