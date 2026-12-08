-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE INDEX messages_bulk_destination ON messages (sub_account_id, account_id, bulk_job_id, (lower(to_addresses[1])))
  WHERE bulk_job_id IS NOT NULL;
