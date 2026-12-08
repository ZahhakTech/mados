-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE engine.due_tools
   SET why = 'A call''s next block of minutes held in the Wallet (an outbound call''s own, or a number dialled on a call), or its end once the Wallet cannot cover it.',
       planned_by = '{calls.start,calls.answer,calls.transfer,calls.add-participant,calls.fallback}'
 WHERE tool = 'calls.blocks.next';
