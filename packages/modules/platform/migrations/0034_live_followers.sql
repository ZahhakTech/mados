-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.live_followers (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  user_id uuid NOT NULL,
  until timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, user_id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES public.sub_accounts (id, account_id)
);

ALTER TABLE public.live_followers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.live_followers FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.live_followers TO mados_migrator USING (true) WITH CHECK (true);
CREATE POLICY app_own ON public.live_followers TO mados_app
  USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
  WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()) AND tenancy.principal_kind() = 'user' AND user_id::text = tenancy.principal_id());
GRANT SELECT, INSERT, UPDATE ON public.live_followers TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.live_followers', 'dropped', 'Who follows a live feed now: the Users of the Account it leaves follow it no more.');
