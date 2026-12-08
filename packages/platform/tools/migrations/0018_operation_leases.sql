-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE tool_operations
  ADD COLUMN holder uuid,
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN again text;
