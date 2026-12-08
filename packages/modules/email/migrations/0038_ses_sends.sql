-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.email_ses_sends (
  ref text PRIMARY KEY CHECK (ref <> ''),
  at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.email_ses_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_ses_sends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.email_ses_sends TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON public.email_ses_sends FROM PUBLIC;
