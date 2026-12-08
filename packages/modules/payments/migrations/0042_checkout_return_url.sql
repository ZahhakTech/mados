-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE payments.checkouts ADD COLUMN return_url text CHECK (return_url IS NULL OR (length(return_url) <= 2000 AND return_url LIKE 'https://%'));
