-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.platform_import_rows (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  import_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  line integer NOT NULL CHECK (line >= 1),
  kind text NOT NULL CHECK (kind IN ('message', 'call', 'booking', 'payment', 'opt-out')),
  data jsonb CHECK (data IS NULL OR jsonb_typeof(data) = 'object'),
  outcome text CHECK (outcome IN ('written', 'skipped')),
  reason text CHECK (reason IS NULL OR length(reason) <= 1000),
  written jsonb CHECK (written IS NULL OR jsonb_typeof(written) = 'object'),
  PRIMARY KEY (sub_account_id, account_id, import_id, position),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE INDEX platform_import_rows_waiting ON public.platform_import_rows (sub_account_id, account_id, import_id, position) WHERE outcome IS NULL;

ALTER TABLE public.platform_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.platform_import_rows TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON public.platform_import_rows TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON public.platform_import_rows TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.platform_import_rows', 'moves', 'An import''s rows go with the Sub-account it wrote into, as the import does.');
