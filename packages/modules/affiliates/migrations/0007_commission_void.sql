-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

-- contract: none the new status check allows every status the running release writes (earned, paid, reversed).

ALTER TABLE affiliate_commissions DROP CONSTRAINT affiliate_commissions_status_check;
ALTER TABLE affiliate_commissions ADD CONSTRAINT affiliate_commissions_status_check CHECK (status IN ('earned', 'paid', 'reversed', 'void'));
