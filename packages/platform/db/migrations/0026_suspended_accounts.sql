-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE accounts ADD COLUMN suspended_at timestamptz;
ALTER TABLE accounts ADD COLUMN suspended_for text CHECK (suspended_for IN ('unpaid', 'ended'));
ALTER TABLE accounts ADD CONSTRAINT accounts_suspended_for CHECK ((suspended_at IS NULL) = (suspended_for IS NULL));
