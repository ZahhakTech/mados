-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX sites_webinar_registrants_by_contact ON sites_webinar_registrants (sub_account_id, contact_id) WHERE contact_id IS NOT NULL;
