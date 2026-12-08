-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.email_smtp_sends (
  ref text PRIMARY KEY CHECK (ref <> ''),
  message_id text NOT NULL CHECK (message_id ~ '^<[^<>]+@[^<>]+>$'),
  state text NOT NULL CHECK (state IN ('sending', 'taken', 'uncertain')),
  at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.email_smtp_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_smtp_sends FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.email_smtp_sends TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON public.email_smtp_sends FROM PUBLIC;
