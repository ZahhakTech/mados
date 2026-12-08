-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE payments.payments
   SET note = 'Gift card •••• ' || right(substr(note, 11), 4)
 WHERE method = 'gift-card' AND note LIKE 'Gift card %' AND note NOT LIKE 'Gift card •••• %';

UPDATE activity_log_lines
   SET before = CASE
         WHEN before ->> 'method' = 'gift-card' AND before ->> 'note' LIKE 'Gift card %' AND before ->> 'note' NOT LIKE 'Gift card •••• %'
           THEN jsonb_set(before, '{note}', to_jsonb('Gift card •••• ' || right(substr(before ->> 'note', 11), 4)))
         ELSE before END,
       after = CASE
         WHEN after ->> 'method' = 'gift-card' AND after ->> 'note' LIKE 'Gift card %' AND after ->> 'note' NOT LIKE 'Gift card •••• %'
           THEN jsonb_set(after, '{note}', to_jsonb('Gift card •••• ' || right(substr(after ->> 'note', 11), 4)))
         ELSE after END
 WHERE record_kind = 'payment'
   AND ((before ->> 'method' = 'gift-card' AND before ->> 'note' LIKE 'Gift card %' AND before ->> 'note' NOT LIKE 'Gift card •••• %')
     OR (after ->> 'method' = 'gift-card' AND after ->> 'note' LIKE 'Gift card %' AND after ->> 'note' NOT LIKE 'Gift card •••• %'));

INSERT INTO activity_secret_fields (record_kind, field, why)
VALUES ('gift-card', 'code', 'A gift card''s code spends it, like cash: only its issue shows it, once.')
ON CONFLICT DO NOTHING;
SELECT activity_hide_secret_fields('gift-card');
