-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.platform_import_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  source text NOT NULL CHECK (source ~ '^[a-z][a-z0-9-]{0,39}$'),
  business_id text NOT NULL CHECK (length(business_id) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('company', 'contact', 'opportunity', 'appointment', 'note', 'task', 'consent', 'pipeline', 'stage', 'field', 'calendar', 'custom-value')),
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 300),
  target_id text NOT NULL CHECK (length(target_id) BETWEEN 1 AND 300),
  made_by uuid,
  last_import uuid NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, source, business_id, kind, source_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE INDEX platform_import_links_made ON public.platform_import_links (sub_account_id, account_id, made_by, kind) WHERE made_by IS NOT NULL;

ALTER TABLE public.platform_import_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_import_links FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.platform_import_links TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON public.platform_import_links TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_import_links TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.platform_import_links', 'moves', 'What an import brought into a Sub-account goes with it, so a later run there still finds it.');

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('imports.resume', 'An import whose source could not answer runs again when the source said to ask again.', '{imports.run}', '{import}');
