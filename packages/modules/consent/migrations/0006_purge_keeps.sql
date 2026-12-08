-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.purge_keeps (relation, rows, why) VALUES
  ('public.consent_entries', NULL, 'The consent and opt-out ledger, which the law requires to be kept.'),
  ('public.consent_confirmations', NULL, 'Confirmations of consent recorded in the ledger.');
