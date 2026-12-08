-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE email_validations ADD COLUMN reason text;
ALTER TABLE email_validation_settings ALTER COLUMN recheck_after_days SET DEFAULT 30;
UPDATE email_validation_settings SET recheck_after_days = 30, version = version + 1 WHERE recheck_after_days = 90;
