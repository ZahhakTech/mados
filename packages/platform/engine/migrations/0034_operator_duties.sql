-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.operator_duties (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  tool text NOT NULL CHECK (tool <> '' AND length(tool) <= 200),
  object_id uuid NOT NULL,
  input jsonb NOT NULL,
  title text NOT NULL CHECK (length(title) <= 300),
  opens_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  claimed_at timestamptz,
  claimed_by text,
  done_at timestamptz,
  done_by text,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);
CREATE UNIQUE INDEX operator_duties_open ON public.operator_duties (sub_account_id, account_id, tool, object_id) WHERE done_at IS NULL AND closed_at IS NULL;
CREATE INDEX operator_duties_queue ON public.operator_duties (account_id, opens_at DESC) WHERE done_at IS NULL AND closed_at IS NULL;

ALTER TABLE public.operator_duties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.operator_duties FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.operator_duties TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_in_scope ON public.operator_duties TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()));
GRANT SELECT, INSERT, UPDATE ON public.operator_duties TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.operator_duties', 'dropped', 'Our Operators'' work in the Account the Sub-account leaves; its module opens a duty again where it moves while the work is still open.');
