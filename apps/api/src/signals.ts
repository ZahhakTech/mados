// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';

export const READS: Record<string, string> = {
  queue_delay_seconds: `SELECT GREATEST(
      coalesce((SELECT extract(epoch FROM now() - min(run_at)) FROM engine.pending WHERE state = 1 AND run_at <= now() AND lease_until < now()), 0),
      coalesce((SELECT extract(epoch FROM now() - min(d.run_at)) FROM engine.dispatch d, (SELECT engine.held_purposes() AS purposes) held
                 WHERE d.state = 0 AND d.run_at <= now() AND d.lease_until < now()
                   AND (d.send_state = 1 OR NOT (held.purposes && ARRAY[d.purpose, '*']))), 0)
    )::float8 AS value`,
  failed_sends: `SELECT count(*)::float8 AS value FROM engine.dispatch
    WHERE state = 0 AND last_error IS NOT NULL AND coalesce(last_error ->> 'code', '') NOT IN ('rate_slot', 'later', 'frozen', 'missed')`,
  ledger_mismatches: `SELECT count(*)::float8 AS value FROM wallet.internal_alert
    WHERE created_at > now() - interval '1 hour' AND (
      kind = 'hour_close_failed'
      OR (kind = 'reconciliation_mismatch' AND (coalesce(detail ->> 'missing', '0') <> '0' OR coalesce(detail ->> 'absorbed', '0') <> '0'))
      OR (kind = 'reconciliation_fee_mismatch' AND (coalesce(detail ->> 'billed', '0') = '0' OR coalesce(detail ->> 'booked', '0') = '0')))`,
  reconciliations_overdue: `SELECT count(DISTINCT (a.detail ->> 'provider', a.detail ->> 'day'))::float8 AS value FROM wallet.internal_alert a
    WHERE a.kind = 'reconciliation_fetch_failed' AND a.created_at > now() - interval '2 hours'
      AND CASE WHEN a.detail ->> 'day' ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN (a.detail ->> 'day')::date END <= (now() AT TIME ZONE 'UTC')::date - 3
      AND NOT EXISTS (SELECT 1 FROM wallet.reconciled_day r WHERE r.provider = a.detail ->> 'provider' AND r.day::text = a.detail ->> 'day')`,
  rates_unread_hours: `SELECT coalesce(max(extract(epoch FROM now() - coalesce(p.whole, p.first)) / 3600), 0)::float8 AS value FROM (
      SELECT provider, min(started_at) AS first,
             max(started_at) FILTER (WHERE outcome IN ('published', 'confirmed')
               AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(unpriced) e WHERE e ->> 'item' LIKE '%:*')) AS whole
        FROM wallet.price_import GROUP BY provider HAVING max(started_at) > now() - interval '8 days') p`,
  connections_stale: `WITH last (account_id, sub_account_id, at, within) AS (
      SELECT account_id, sub_account_id, synced_at, interval '6 hours' FROM mail_sync.sign_ins WHERE status = 'live'
      UNION ALL
      -- Google and Outlook calendars this server signed in to; iCloud's is read only when it changed.
      SELECT o.account_id, o.sub_account_id, coalesce((o.data ->> 'lastSyncedAt')::timestamptz, o.created_at), interval '6 hours'
        FROM calendar_objects o JOIN calendar_providers.sign_ins s ON s.ref = o.data ->> 'account'
       WHERE o.kind = 'calendar-connection' AND o.deleted_at IS NULL AND o.data ->> 'status' = 'connected' AND o.data ->> 'kind' = 'calendar' AND s.provider <> 'icloud'
      UNION ALL
      -- Social, review and ad accounts once read (one whose network gives nothing to read never is), from their last read or reconnect.
      SELECT account_id, sub_account_id, greatest(synced_at, connected_at), interval '24 hours' FROM social_accounts WHERE status = 'connected' AND synced_at IS NOT NULL
      UNION ALL
      SELECT account_id, sub_account_id, greatest(synced_at, connected_at), interval '24 hours' FROM review_sources WHERE status = 'connected' AND synced_at IS NOT NULL
      UNION ALL
      SELECT account_id, sub_account_id, greatest(synced_at, connected_at), interval '24 hours' FROM ad_accounts WHERE status = 'connected' AND synced_at IS NOT NULL)
    SELECT count(*)::float8 AS value FROM last
      JOIN public.sub_accounts s ON s.account_id = last.account_id AND s.id = last.sub_account_id AND s.deleted_at IS NULL AND s.paused_at IS NULL
      JOIN public.accounts c ON c.id = s.account_id AND c.closed_at IS NULL AND c.purged_at IS NULL
     WHERE last.at < now() - last.within`,
};

export interface Signals {
  stop(): void;
}

export function startSignals(options: { migrator: pg.Pool; failures: { count: number }; everyMs?: number }): Signals {
  let reported = options.failures.count;
  const read = async (): Promise<void> => {
    const signals: Record<string, number | null> = {};
    for (const [name, sql] of Object.entries(READS)) {
      try {
        const { rows } = await options.migrator.query<{ value: number }>(sql);
        signals[name] = rows[0]?.value ?? 0;
      } catch {
        signals[name] = null;
      }
    }
    signals['permission_failures'] = options.failures.count - reported;
    reported = options.failures.count;
    console.log(JSON.stringify({ severity: 'INFO', message: 'ops.signals', signals }));
  };
  const timer = setInterval(() => void read(), options.everyMs ?? 60_000);
  timer.unref();
  void read();
  return { stop: () => clearInterval(timer) };
}
