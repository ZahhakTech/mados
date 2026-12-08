-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.platform_reset_entries (
  account_id uuid NOT NULL REFERENCES public.accounts (id),
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  ended_at timestamptz NOT NULL,
  tenant jsonb NOT NULL,
  brand_id uuid,
  host text NOT NULL,
  retry_at timestamptz,
  PRIMARY KEY (account_id, id)
);
CREATE INDEX platform_reset_entries_due ON public.platform_reset_entries (ended_at);

ALTER TABLE public.platform_reset_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_reset_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.platform_reset_entries TO mados_migrator USING (true) WITH CHECK (true);
