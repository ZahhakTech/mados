-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.email_platform_mail_undetermined (
  address text NOT NULL CHECK (address = lower(address) AND position('@' IN address) > 1),
  event_id text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (address, event_id)
);
ALTER TABLE public.email_platform_mail_undetermined ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_platform_mail_undetermined FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.email_platform_mail_undetermined TO mados_migrator USING (true) WITH CHECK (true);
