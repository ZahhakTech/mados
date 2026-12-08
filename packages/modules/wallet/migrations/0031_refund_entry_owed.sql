-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

alter table wallet.refund_request add column entry_tenant jsonb;
alter table wallet.refund_request add column entry_owed boolean not null default false;
alter table wallet.refund_request add column entry_retry_at timestamptz;
create index refund_request_entry_owed on wallet.refund_request (created_at) where entry_owed;
