-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE tool_rights (
  tool text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$'),
  module text NOT NULL CHECK (btrim(module) <> ''),
  action text NOT NULL CHECK (btrim(action) <> ''),
  PRIMARY KEY (tool, module, action)
);
CREATE INDEX tool_rights_by_right ON tool_rights (module, action);
ALTER TABLE tool_rights ENABLE ROW LEVEL SECURITY;
ALTER TABLE tool_rights FORCE ROW LEVEL SECURITY;
CREATE POLICY migrator_all ON tool_rights TO mados_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON tool_rights FROM PUBLIC;
