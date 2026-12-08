-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DELETE FROM tenancy.move_rules WHERE relation = 'public.membership_sign_in_attempts';
DROP TABLE membership_sign_in_attempts;
