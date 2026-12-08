-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.estimates
  ADD COLUMN title text CHECK (title IS NULL OR char_length(title) <= 100),
  ADD COLUMN terms text CHECK (terms IS NULL OR char_length(terms) <= 20000);
