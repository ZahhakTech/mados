// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { OUTBOX_RETENTION_MS, SnapshotRelay, applyOnce, type OutboxEvent } from '@mados/outbox';
import pg from 'pg';
import { projectionsOf, type FactOf, type Projection, type Registry } from './registry.ts';

export const CONSUMER = 'reporting.metrics';

export interface FactsConsumer {
  apply(events: readonly OutboxEvent[]): Promise<number>;
  runDue(): Promise<number>;
  reconcile(): Promise<number>;
  settle(): Promise<void>;
  stop(): Promise<void>;
}

export interface FactsOptions {
  migrator: pg.Pool;
  registry: Registry;
  run?: boolean;
  idleMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

const CHANGE_DATA = `coalesce(l.after, '{}'::jsonb) || jsonb_build_object('id', l.record_id, 'version', l.version_after::text,
  'deleted', l.after IS NULL OR l.after ->> 'deleted_at' IS NOT NULL)`;
function factRow(projection: Projection, data: Readonly<Record<string, unknown>>, at: Date): (FactOf & { fact: string }) | null {
  const fact = projection.project(data, { at: at.toISOString() });
  if (!fact || (fact.on === undefined) === (fact.at === undefined || Number.isNaN(Date.parse(fact.at)))) return null;
  return { ...fact, fact: projection.fact };
}

async function putFact(db: pg.ClientBase | pg.Pool, event: { subAccountId: string; accountId: string }, fact: FactOf & { fact: string }): Promise<void> {
  await db.query(
    `INSERT INTO metric_facts (sub_account_id, account_id, metric, id, at, on_date, at_other, value, currency, contact_id, dims, deleted, updated_at)
     VALUES ($1, $2, $3, $4, $5, $12, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT (sub_account_id, account_id, metric, id) DO UPDATE SET at = EXCLUDED.at, on_date = EXCLUDED.on_date, at_other = EXCLUDED.at_other, value = EXCLUDED.value,
       currency = EXCLUDED.currency, contact_id = EXCLUDED.contact_id, dims = EXCLUDED.dims, deleted = EXCLUDED.deleted, updated_at = now()
     WHERE EXCLUDED.metric NOT IN ('ad-campaign-catalogue', 'ad-account-catalogue') OR coalesce((metric_facts.dims ->> 'catalogueVersion')::bigint, 0) <= (EXCLUDED.dims ->> 'catalogueVersion')::bigint`,
    [
      event.subAccountId,
      event.accountId,
      fact.fact,
      fact.id,
      fact.on === undefined && fact.at !== undefined ? new Date(fact.at) : null,
      fact.atOther ? new Date(fact.atOther) : null,
      fact.value ?? 1,
      fact.currency ?? null,
      fact.contactId ?? null,
      JSON.stringify(fact.dims ?? {}),
      fact.deleted ?? false,
      fact.on ?? null,
    ],
  );
}

const DUE_CHECK_MS = 60_000;

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

export function createFactsConsumer(options: FactsOptions): FactsConsumer {
  const projections = projectionsOf(options.registry);
  const now = options.now ?? Date.now;

  async function apply(events: readonly OutboxEvent[]): Promise<number> {
    let applied = 0;
    for (const event of events) {
      if (event.subAccountId === null) continue;
      const wanted = projections.get(event.kind === 'business' ? event.type : `change/${event.recordKind}`);
      if (!wanted) continue;
      const place = { subAccountId: event.subAccountId, accountId: event.accountId };
      const result = await applyOnce(options.migrator, CONSUMER, event, async (tx) => {
        const data = event.kind === 'business' ? event.data : (await tx.query<{ data: Record<string, unknown> }>(
          `SELECT ${CHANGE_DATA} AS data FROM activity_log_lines l
            WHERE l.account_id = $1 AND l.sub_account_id = $2 AND l.entry_id = $3 AND l.record_kind = $4 AND l.record_id = $5 AND l.version_after = $6`,
          [event.accountId, event.subAccountId, event.activityId, event.recordKind, event.recordId, event.version],
        )).rows[0]?.data;
        if (!data) return;
        for (const p of wanted) {
          const fact = factRow(p, data, event.createdAt);
          if (fact) await putFact(tx, place, fact);
        }
      });
      if (result === 'applied') applied++;
    }
    return applied;
  }

  async function reconcile(): Promise<number> {
    const types = [...projections.keys()];
    if (types.length === 0) return 0;
    const { rows } = await options.migrator.query<{ sub_account_id: string; account_id: string; event_type: string; data: Record<string, unknown>; created_at: Date }>(
      `SELECT e.sub_account_id, e.account_id, e.event_type, e.data, e.created_at, e.txid, e.seq FROM outbox_events e
        WHERE e.kind = 'business' AND e.event_type = ANY ($1::text[]) AND e.sub_account_id IS NOT NULL AND e.created_at > now() - make_interval(secs => $2::double precision / 1000)
        UNION ALL
        SELECT e.sub_account_id, e.account_id, 'change/' || e.record_kind, ${CHANGE_DATA}, e.created_at, e.txid, e.seq FROM outbox_events e
          JOIN activity_log_lines l ON l.account_id = e.account_id AND l.sub_account_id = e.sub_account_id AND l.entry_id = e.activity_id
           AND l.record_kind = e.record_kind AND l.record_id = e.record_id AND l.version_after = e.record_version
        WHERE e.kind = 'change' AND e.record_kind = ANY ($3::text[]) AND e.sub_account_id IS NOT NULL AND e.created_at > now() - make_interval(secs => $2::double precision / 1000)
        ORDER BY txid, seq`,
      [types, OUTBOX_RETENTION_MS, types.filter((type) => type.startsWith('change/')).map((type) => type.slice('change/'.length))],
    );
    const latest = new Map<string, { place: { subAccountId: string; accountId: string }; fact: FactOf & { fact: string } }>();
    for (const row of rows) {
      for (const p of projections.get(row.event_type) ?? []) {
        const fact = factRow(p, row.data, row.created_at);
        if (fact) latest.set(`${row.sub_account_id}/${row.account_id}/${fact.fact}/${fact.id}`, { place: { subAccountId: row.sub_account_id, accountId: row.account_id }, fact });
      }
    }
    let rebuilt = 0;
    for (const { place, fact } of latest.values()) {
      const { rows: held } = await options.migrator.query<{ at: Date | null; on_date: string | null; at_other: Date | null; value: string; currency: string | null; contact_id: string | null; dims: Record<string, unknown>; deleted: boolean }>(
        `SELECT at, to_char(on_date, 'YYYY-MM-DD') AS on_date, at_other, value::text AS value, currency, contact_id, dims, deleted FROM metric_facts
          WHERE sub_account_id = $1 AND account_id = $2 AND metric = $3 AND id = $4`,
        [place.subAccountId, place.accountId, fact.fact, fact.id],
      );
      const kept = held[0];
      const beforeVersion = kept?.dims['catalogueVersion'];
      const afterVersion = fact.dims?.['catalogueVersion'];
      if (typeof beforeVersion === 'string' && typeof afterVersion === 'string' && /^\d+$/.test(beforeVersion) && /^\d+$/.test(afterVersion) && BigInt(beforeVersion) > BigInt(afterVersion)) continue;
      const want = {
        at: fact.on === undefined && fact.at !== undefined ? new Date(fact.at).getTime() : null,
        on: fact.on ?? null,
        atOther: fact.atOther ? new Date(fact.atOther).getTime() : null,
        value: Number(fact.value ?? 1),
        currency: fact.currency ?? null,
        contactId: fact.contactId ?? null,
        dims: JSON.stringify(Object.entries(fact.dims ?? {}).sort(([a], [b]) => a.localeCompare(b))),
        deleted: fact.deleted ?? false,
      };
      const same =
        kept !== undefined &&
        (kept.at === null ? null : new Date(kept.at).getTime()) === want.at &&
        kept.on_date === want.on &&
        (kept.at_other === null ? null : new Date(kept.at_other).getTime()) === want.atOther &&
        Number(kept.value) === want.value &&
        kept.currency === want.currency &&
        kept.contact_id === want.contactId &&
        JSON.stringify(Object.entries(kept.dims).sort(([a], [b]) => a.localeCompare(b))) === want.dims &&
        kept.deleted === want.deleted;
      if (same) continue;
      await putFact(options.migrator, place, fact);
      rebuilt++;
    }
    if (rebuilt > 0) options.log?.(`reporting.metrics: the nightly reconciliation rebuilt ${rebuilt} fact(s) that differed from their events`);
    return rebuilt;
  }

  let lastDay: string | null = null;
  let due: Promise<number> | null = null;
  async function dueNow(): Promise<number> {
    await Promise.resolve();
    const today = dayOf(now());
    if (lastDay === null || lastDay === today) {
      lastDay = today;
      return 0;
    }
    const rebuilt = await reconcile();
    lastDay = today;
    return rebuilt;
  }
  function runDue(): Promise<number> {
    if (due !== null) return due;
    const running = dueNow().finally(() => {
      due = null;
    });
    due = running;
    return running;
  }
  void runDue();

  const relay =
    options.run === false
      ? null
      : new SnapshotRelay({
          name: CONSUMER,
          connect: async () => {
            const client = new pg.Client(options.migrator.options);
            client.on('error', () => undefined);
            await client.connect();
            return client;
          },
          publish: async (events) => {
            await apply(events);
          },
          idleMs: options.idleMs ?? 250,
          retryMs: 1000,
          ...(options.log ? { log: options.log } : {}),
        });
  relay?.start();
  const dueTimer = options.run !== false ? setInterval(() => void runDue().catch((error: unknown) => options.log?.(`reporting.metrics: the nightly reconciliation failed: ${String(error)}`)), DUE_CHECK_MS) : null;
  dueTimer?.unref();

  return {
    apply,
    runDue,
    reconcile,
    settle: async () => relay?.settle(),
    async stop() {
      if (dueTimer) clearInterval(dueTimer);
      await relay?.stop();
    },
  };
}
