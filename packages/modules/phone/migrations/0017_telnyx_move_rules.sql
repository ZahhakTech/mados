-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('phone.telnyx_commands', 'moves', 'Call command receipts follow the Sub-account so its pending calls cannot dial twice after a move.'),
  ('phone.telnyx_call_legs', 'moves', 'A call leg and its late signed recording or status report belong with the original number and Call.');
