-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE opportunities ADD COLUMN close_date_slips integer NOT NULL DEFAULT 0 CHECK (close_date_slips >= 0);
ALTER TABLE opportunities ADD COLUMN close_date_last date;

UPDATE opportunities o SET close_date_last = o.expected_close_date WHERE o.expected_close_date IS NOT NULL;
UPDATE opportunities o SET close_date_slips = s.n
FROM (
  SELECT l.sub_account_id, l.account_id, l.record_id, count(*)::int AS n
  FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
  WHERE l.record_kind = 'opportunity' AND e.undo_of IS NULL
    AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = e.account_id AND u.undo_of = e.id)
    AND l.before ->> 'expectedCloseDate' IS NOT NULL AND l.after ->> 'expectedCloseDate' > l.before ->> 'expectedCloseDate'
  GROUP BY l.sub_account_id, l.account_id, l.record_id
) s
WHERE o.sub_account_id = s.sub_account_id AND o.account_id = s.account_id AND o.id = s.record_id;
