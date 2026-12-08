-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE brand_edge_hosts (
  account_id uuid NOT NULL REFERENCES accounts (id),
  host text NOT NULL,
  brand_id uuid NOT NULL,
  certificate text NOT NULL CHECK (certificate IN ('pending', 'issued')),
  bound_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, host)
);
ALTER TABLE brand_edge_hosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_edge_hosts FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON brand_edge_hosts TO mados_migrator USING (true) WITH CHECK (true);
