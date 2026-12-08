-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

create index usage_event_reservation on wallet.usage_event (reservation_id) where reservation_id is not null;
