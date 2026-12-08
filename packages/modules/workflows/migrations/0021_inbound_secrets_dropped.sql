-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE workflows w
   SET inbound = (
     SELECT jsonb_object_agg(e.key, CASE WHEN e.value ? 'connectionId' THEN e.value - 'secret' ELSE e.value END)
       FROM jsonb_each(w.inbound) e)
 WHERE EXISTS (SELECT 1 FROM jsonb_each(w.inbound) e WHERE e.value ? 'connectionId' AND e.value ? 'secret');
