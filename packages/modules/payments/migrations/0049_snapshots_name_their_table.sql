-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

SELECT activity_hide_relation_secrets(kind, 'payments.' || tbl)
  FROM (VALUES
    ('invoice', 'invoices'),
    ('saved-card', 'cards'),
    ('card-link', 'card_links'),
    ('gift-card', 'gift_cards'),
    ('payment-link', 'links'),
    ('subscription', 'subscriptions'),
    ('document-recipient', 'document_recipients')
  ) AS t(kind, tbl);
