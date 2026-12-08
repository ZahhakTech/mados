-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE engine.due_tools SET planned_by_kinds = '{provider,visitor,member}' WHERE tool = 'payments.subscriptions.renew';
