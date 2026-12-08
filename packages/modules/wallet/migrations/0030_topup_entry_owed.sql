-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

alter table wallet.topup add column entry_tenant jsonb;
alter table wallet.topup add column entry_owed boolean not null default false;
alter table wallet.topup add column entry_retry_at timestamptz;
create index topup_entry_owed on wallet.topup (posted_at) where entry_owed;
