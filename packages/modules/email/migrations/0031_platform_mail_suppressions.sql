-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.email_platform_mail_suppressions (
  address text PRIMARY KEY CHECK (address = lower(address) AND position('@' IN address) > 1),
  reason text NOT NULL CHECK (reason IN ('bounce', 'complaint')),
  bounce_kind text,
  at timestamptz NOT NULL DEFAULT now(),
  event_id text
);
ALTER TABLE public.email_platform_mail_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_platform_mail_suppressions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.email_platform_mail_suppressions TO mados_migrator USING (true) WITH CHECK (true);
