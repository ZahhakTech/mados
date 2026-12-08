-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why) VALUES
  ('payments.subscriptions', 'card_token', 'A public page token: the card link''s own token (payments.card_links.token), which the reminder emails carry in the card page''s address.');
