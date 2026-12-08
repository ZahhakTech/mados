-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE public.platform_script_host_blocks (
  host text PRIMARY KEY CHECK (host = lower(host) AND host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' AND length(host) <= 253),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  blocked_by text NOT NULL,
  blocked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.platform_script_host_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_script_host_blocks FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON public.platform_script_host_blocks TO mados_migrator USING (true) WITH CHECK (true);
