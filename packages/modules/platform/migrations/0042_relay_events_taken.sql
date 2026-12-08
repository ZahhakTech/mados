-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.platform_relay_events (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 200),
  digest text NOT NULL CHECK (length(digest) = 64),
  status integer,
  body text,
  taken_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_relay_events_taken_at ON public.platform_relay_events (taken_at);
ALTER TABLE public.platform_relay_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_relay_events FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.platform_relay_events TO mados_migrator USING (true) WITH CHECK (true);
