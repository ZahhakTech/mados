-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX contacts_folded_by_id ON contacts (sub_account_id, account_id, id) INCLUDE (first_name_folded, last_name_folded, city_folded, company_name_folded);
