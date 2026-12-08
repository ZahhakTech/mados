-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO engine.due_tools (tool, why, planned_by, planned_by_kinds) VALUES
  ('phone.months.charge', 'A month the carrier bills us for a number while it is held or an A2P campaign while it is approved, charged to the Wallet, and the next month planned.',
   '{phone-numbers.buy,phone-numbers.restore,number-pools.create,number-pools.update,phone-ports.create,a2p-campaigns.create}', '{provider}'),
  ('phone.arrears.check', 'The Wallet that pays for a number or an A2P campaign in arrears: said in Needs attention, warned of after 30 days, and the number released or the campaign deleted 7 days after the warning.',
   '{phone.months.charge}', '{}');

UPDATE phone.objects
   SET data = jsonb_set(data, '{type}', '"toll-free"'), version = version + 1
 WHERE kind = 'number' AND data ->> 'source' = 'ported' AND data ->> 'type' = 'local'
   AND data ->> 'number' ~ '^\+18(00|33|44|55|66|77|88)';

INSERT INTO engine.scheduled_event (sub_account_id, account_id, key, type, record_kind, record_id, data, run_at, tool)
SELECT o.sub_account_id, o.account_id, 'phone.month:' || o.id, 'phone.month-due', o.kind, o.id,
       jsonb_build_object('kind', o.kind, 'id', o.id, 'item', o.item,
                          'from', to_char(o.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'n', m.n,
                          'phase', CASE WHEN p.fund > now() + interval '15 minutes' THEN 'fund' ELSE 'charge' END),
       CASE WHEN p.fund > now() + interval '15 minutes' THEN p.fund ELSE greatest(m.start, now() + interval '15 minutes') END, 'phone.months.charge'
  FROM (
    SELECT n.id, n.account_id, n.sub_account_id, 'number' AS kind, 'number.' || (n.data ->> 'type') || '.month' AS item,
           coalesce((n.data ->> 'monthsFrom')::timestamptz, greatest(n.created_at, (
             SELECT max(e.at) FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
              WHERE l.account_id = n.account_id AND l.record_kind = 'phone-number' AND l.record_id = n.id
                AND ((l.before -> 'data' ->> 'status' = 'released' AND l.after -> 'data' ->> 'status' = 'active')
                     OR (l.before ->> 'subAccountId' IS NOT NULL AND l.after ->> 'subAccountId' IS NOT NULL
                         AND l.before ->> 'subAccountId' IS DISTINCT FROM l.after ->> 'subAccountId'))))) AS at
      FROM phone.objects n
     WHERE n.kind = 'number' AND n.deleted_at IS NULL AND n.sub_account_id IS NOT NULL
       AND n.data ->> 'status' = 'active' AND n.data ->> 'source' IN ('bought', 'ported')
       AND coalesce(n.data ->> 'channel', '') <> 'whatsapp'
    UNION ALL
    SELECT c.id, c.account_id, c.sub_account_id, 'campaign', 'a2p.campaign.month.standard',
           coalesce((SELECT max(e.at) FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
                      WHERE l.account_id = c.account_id AND l.record_kind = 'phone-campaign' AND l.record_id = c.id
                        AND l.after -> 'data' ->> 'status' = 'approved'
                        AND coalesce(l.before -> 'data' ->> 'status', '') <> 'approved'
                        AND coalesce(l.before -> 'data' ->> 'standing', '') <> 'suspended'), c.created_at)
      FROM phone.objects c
     WHERE c.kind = 'campaign' AND c.deleted_at IS NULL AND c.sub_account_id IS NOT NULL
       AND (c.data ->> 'status' = 'approved' OR c.data ->> 'standing' = 'suspended')
  ) o
 CROSS JOIN LATERAL (SELECT o.at AT TIME ZONE 'UTC' AS utc) a
 CROSS JOIN LATERAL (
   SELECT c.n, c.start FROM (
     SELECT s.n, (date_trunc('month', a.utc) + make_interval(months => s.n)
                  + make_interval(days => (SELECT least(extract(day FROM a.utc)::int,
                                                        min(extract(day FROM date_trunc('month', a.utc) + make_interval(months => k + 1) - interval '1 day'))::int)
                                             FROM generate_series(1, s.n) AS k) - 1)
                  + (a.utc - date_trunc('day', a.utc))) AT TIME ZONE 'UTC' AS start
       FROM generate_series(1, (extract(year FROM age(now(), o.at)) * 12 + extract(month FROM age(now(), o.at)))::int + 2) AS s(n)
   ) c
    WHERE c.start > now()
    ORDER BY c.n
    LIMIT 1
 ) m
 CROSS JOIN LATERAL (SELECT (date_trunc('day', m.start AT TIME ZONE 'UTC') - interval '3 days') AT TIME ZONE 'UTC' AS fund) p
ON CONFLICT (sub_account_id, account_id, key) DO NOTHING;
