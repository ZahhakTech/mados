// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { SnapshotRelay, type ChangeNotice, type OutboxEvent } from '@mados/outbox';
import { KINDS, hiddenAnywhere, recordDocuments, type Place } from '@mados/record-core';
import pg, { type ClientBase } from 'pg';
import { INDEXES, MeiliError, indexUid, meili, waitTask, type IndexName, type SearchIndexOptions } from './meili.ts';

type SourceIndex = Exclude<IndexName, 'state'>;

export interface SearchSource {
  index: SourceIndex;
  takes(kind: string): boolean;
  documents(db: ClientBase, place: Place, kind: string, ids: readonly string[]): Promise<{ id: string }[]>;
  every(db: ClientBase, after: Keyset | null, limit: number, sub?: string): Promise<(Keyset & { kind: string })[]>;
  count?(db: ClientBase): Promise<number>;
}

export interface Keyset {
  sub: string;
  acct: string;
  id: string;
}

const RECORDS: SearchSource = {
  index: 'records',
  takes: (kind) => kind in KINDS || kind.startsWith('custom:'),
  documents: async (db, place, kind, ids) => recordDocuments(db, place, kind, ids, await hiddenAnywhere(db, place)),
  async every(db, after, limit, sub) {
    const { rows } = await db.query<Keyset & { kind: string }>(
      `SELECT sub_account_id AS sub, account_id AS acct, kind, id FROM records
       WHERE deleted_at IS NULL AND ($1::uuid IS NULL OR (sub_account_id, account_id, id) > ($1::uuid, $2::uuid, $3::uuid))
         AND ($5::uuid IS NULL OR sub_account_id = $5::uuid)
       ORDER BY sub_account_id, account_id, id LIMIT $4`,
      [after?.sub ?? null, after?.acct ?? null, after?.id ?? null, limit, sub ?? null],
    );
    return rows;
  },
  async count(db) {
    const { rows } = await db.query<{ n: string }>('SELECT coalesce(sum(live), 0) AS n FROM record_counts');
    return Number(rows[0]?.n ?? 0);
  },
};

const sources: SearchSource[] = [RECORDS];

export function registerSearchSource(source: SearchSource): void {
  if (!sources.includes(source)) sources.push(source);
}

const SETTINGS: Record<SourceIndex, { filterableAttributes: string[] } & Record<string, unknown>> = {
  records: {
    filterableAttributes: ['sub', 'kind', 'seers'],
    displayedAttributes: ['id', 'kind', 'sub'],
    typoTolerance: { disableOnNumbers: true },
    proximityPrecision: 'byAttribute',
  },
  messages: {
    filterableAttributes: ['sub', 'channel', 'at'],
    sortableAttributes: ['at'],
    displayedAttributes: ['id', 'sub'],
    typoTolerance: { disableOnNumbers: true },
    proximityPrecision: 'byAttribute',
  },
};

interface Group {
  source: SearchSource;
  place: Place;
  kind: string;
  ids: Set<string>;
}

function group(groups: Map<string, Group>, source: SearchSource, place: Place, kind: string, id: string): void {
  const key = `${place.subAccountId}/${place.accountId}/${kind}`;
  const found = groups.get(key) ?? { source, place, kind, ids: new Set<string>() };
  found.ids.add(id);
  groups.set(key, found);
}

export const RELAY = 'search.index';
const PAGE = 1_000;

export interface SearchFeedOptions {
  migrator: pg.Pool;
  index: SearchIndexOptions;
  fresh?: boolean;
  idleMs?: number;
  onError?: (error: unknown) => void;
  log?: (message: string) => void;
}

export interface SearchFeed {
  settle(): Promise<void>;
  stop(): Promise<void>;
  drop(): Promise<void>;
}

export function startSearchFeed(options: SearchFeedOptions): SearchFeed {
  const { index, migrator } = options;
  const log = options.log ?? (() => undefined);
  const idleMs = options.idleMs ?? 250;
  const lastTask = new Map<IndexName, number>();
  const quit = new AbortController();
  const call = <T>(method: string, path: string, body?: unknown): Promise<T> => meili<T>(index, method, path, body, quit.signal);
  const applied = (uid: number): Promise<void> => waitTask(index, uid, quit.signal);
  let checkedAt = 0;

  async function dropAll(signal?: AbortSignal): Promise<void> {
    for (const name of INDEXES) {
      const task = await meili<{ taskUid: number }>(index, 'DELETE', `/indexes/${indexUid(index, name)}`, undefined, signal).catch(() => null);
      if (task) await waitTask(index, task.taskUid, signal).catch(() => undefined);
    }
  }

  const enqueued = (name: IndexName, task: { taskUid: number }) => lastTask.set(name, Math.max(lastTask.get(name) ?? 0, task.taskUid));

  async function write(name: IndexName, docs: readonly { id: string }[], gone: readonly string[]): Promise<void> {
    const uid = indexUid(index, name);
    if (docs.length > 0) enqueued(name, await call('POST', `/indexes/${uid}/documents`, docs));
    if (gone.length > 0) enqueued(name, await call('POST', `/indexes/${uid}/documents/delete-batch`, gone));
  }

  interface Rebuild {
    index: IndexName;
    subs: ReadonlySet<string> | null;
    touched: Map<string, Group>;
    run: Promise<void>;
  }
  const rebuilds = new Map<string, Rebuild>();
  const ended: Rebuild[] = [];

  function startRebuild(key: string, name: IndexName, subs: ReadonlySet<string> | null, work: () => Promise<void>): void {
    const rebuild: Rebuild = { index: name, subs, touched: new Map(), run: Promise.resolve() };
    rebuild.run = work()
      .catch((error: unknown) => {
        log(`search: rebuilding ${key}: ${error instanceof Error ? error.message : String(error)}`);
        options.onError?.(error);
      })
      .finally(() => {
        rebuilds.delete(key);
        ended.push(rebuild);
        checkedAt = 0;
        relay.wake();
      });
    rebuilds.set(key, rebuild);
  }

  async function rebuild(source: SearchSource, subs: readonly string[] | null = null): Promise<void> {
    let count = 0;
    let docs: { id: string }[] = [];
    const flush = async (): Promise<void> => {
      if (docs.length === 0 || stopped) return;
      await write(source.index, docs, []);
      const task = lastTask.get(source.index);
      if (task !== undefined) await applied(task);
      count += docs.length;
      docs = [];
    };
    for (const sub of subs ?? [null]) {
      if (stopped) break;
      let after: Keyset | null = null;
      for (;;) {
        const client = await migrator.connect();
        let page: (Keyset & { kind: string })[];
        try {
          page = stopped ? [] : await source.every(client, after, PAGE, ...(sub === null ? [] : [sub]));
          const groups = new Map<string, Group>();
          for (const row of page) group(groups, source, { subAccountId: row.sub, accountId: row.acct }, row.kind, row.id);
          for (const g of groups.values()) for (const item of (await source.documents(client, g.place, g.kind, [...g.ids]))) docs.push(item);
        } finally {
          client.release();
        }
        if (docs.length >= PAGE) await flush();
        if (page.length < PAGE) break;
        const last = page.at(-1);
        after = last ? { sub: last.sub, acct: last.acct, id: last.id } : null;
      }
    }
    await flush();
    log(`search: rebuilt ${count} ${source.index} documents${subs === null ? '' : ` of ${subs.length} Sub-accounts`} from Postgres`);
  }

  let leftOut: Map<string, string> | null = null;

  async function hiddenNow(client: ClientBase): Promise<Map<string, string>> {
    const { rows } = await client.query<{ sub: string; keys: string[] }>(
      `SELECT s.id AS sub, array_agg(DISTINCT k ORDER BY k) AS keys FROM roles r
       JOIN sub_accounts s ON s.account_id = r.account_id AND (r.sub_account_id IS NULL OR r.sub_account_id = s.id)
       CROSS JOIN LATERAL unnest(r.hidden_fields) k
       WHERE r.deleted_at IS NULL GROUP BY s.id`,
    );
    return new Map(rows.map((r) => [r.sub, r.keys.join(',')]));
  }

  async function keepLeftOut(sets: ReadonlyMap<string, string>, subs: readonly string[]): Promise<void> {
    const uid = indexUid(index, 'state');
    const kept = subs.filter((sub) => (sets.get(sub) ?? '') !== '');
    const gone = subs.filter((sub) => (sets.get(sub) ?? '') === '');
    if (kept.length > 0) await applied((await call<{ taskUid: number }>('POST', `/indexes/${uid}/documents`, kept.map((sub) => ({ id: sub, hidden: sets.get(sub) })))).taskUid);
    if (gone.length > 0) await applied((await call<{ taskUid: number }>('POST', `/indexes/${uid}/documents/delete-batch`, gone)).taskUid);
    for (const sub of subs) {
      const set = sets.get(sub) ?? '';
      if (set === '') leftOut?.delete(sub);
      else leftOut?.set(sub, set);
    }
  }

  async function followHidden(): Promise<void> {
    if ([...rebuilds.values()].some((r) => r.index === 'records')) return;
    const client = await migrator.connect();
    let now: Map<string, string>;
    try {
      now = await hiddenNow(client);
    } finally {
      client.release();
    }
    if (leftOut === null) {
      const found = await call<{ results: { id: string; hidden: string }[] }>('GET', `/indexes/${indexUid(index, 'state')}/documents?limit=100000&fields=id,hidden`).catch((error: unknown) => {
        if (error instanceof MeiliError && error.code === 'index_not_found') return { results: [] };
        throw error;
      });
      leftOut = new Map(found.results.map((d) => [d.id, d.hidden]));
    }
    const was = leftOut;
    const subs = [...new Set([...now.keys(), ...was.keys()])].filter((s) => (now.get(s) ?? '') !== (was.get(s) ?? '')).slice(0, PAGE);
    const source = sources.find((s) => s.index === 'records');
    if (subs.length === 0 || !source) return;
    startRebuild('records:hidden', 'records', new Set(subs), async () => {
      await rebuild(source, subs);
      await keepLeftOut(now, subs);
    });
  }

  async function short(name: IndexName, source: SearchSource): Promise<boolean> {
    if (!source.count) return false;
    const stats = await call<{ numberOfDocuments: number }>('GET', `/indexes/${indexUid(index, name)}/stats`);
    const client = await migrator.connect();
    try {
      return stats.numberOfDocuments < (await source.count(client)) / 2 - 1000;
    } finally {
      client.release();
    }
  }

  async function ensure(): Promise<void> {
    if (performance.now() - checkedAt < 5_000) return;
    checkedAt = performance.now();
    for (const name of new Set(sources.map((s) => s.index))) {
      if (rebuilds.has(name)) continue;
      const uid = indexUid(index, name);
      const settings = SETTINGS[name];
      const filterable = await call<string[]>('GET', `/indexes/${uid}/settings/filterable-attributes`).catch((error: unknown) => {
        if (error instanceof MeiliError && error.code === 'index_not_found') return null;
        throw error;
      });
      const set = filterable !== null && [...filterable].sort().join() === [...settings.filterableAttributes].sort().join();
      if (!set) {
        if (filterable === null) await applied((await call<{ taskUid: number }>('POST', '/indexes', { uid, primaryKey: 'id' })).taskUid);
        await applied((await call<{ taskUid: number }>('PATCH', `/indexes/${uid}/settings`, settings)).taskUid);
      }
      const due: SearchSource[] = [];
      for (const source of sources.filter((s) => s.index === name)) if (!set || (await short(name, source))) due.push(source);
      if (due.length === 0) continue;
      startRebuild(name, name, null, async () => {
        const client = await migrator.connect();
        const sets = await hiddenNow(client).finally(() => client.release());
        for (const source of due) await rebuild(source);
        if (name === 'records') {
          if (leftOut === null) leftOut = new Map();
          await keepLeftOut(sets, [...new Set([...sets.keys(), ...leftOut.keys()])]);
        }
      });
    }
    await followHidden();
  }

  async function rewriteTouched(): Promise<void> {
    for (const rebuild of ended.splice(0)) await writeGroups([...rebuild.touched.values()]);
  }

  async function writeGroups(groups: readonly Group[]): Promise<void> {
    if (groups.length === 0) return;
    const client = await migrator.connect();
    try {
      for (const { source, place, kind, ids } of groups) {
        const docs = await source.documents(client, place, kind, [...ids]);
        const kept = new Set(docs.map((d) => d.id));
        await write(source.index, docs, [...ids].filter((id) => !kept.has(id)));
      }
    } finally {
      client.release();
    }
  }

  async function apply(events: readonly OutboxEvent[]): Promise<void> {
    const groups = new Map<string, Group>();
    for (const event of events) {
      if (event.kind !== 'change' || event.subAccountId === null) continue;
      const notice: ChangeNotice = event;
      const source = sources.find((s) => s.takes(notice.recordKind));
      if (source) group(groups, source, { subAccountId: notice.subAccountId ?? '', accountId: notice.accountId }, notice.recordKind, notice.recordId);
    }
    for (const g of groups.values()) {
      for (const r of rebuilds.values()) {
        if (r.index === g.source.index && (r.subs === null || r.subs.has(g.place.subAccountId))) for (const id of g.ids) group(r.touched, g.source, g.place, g.kind, id);
      }
    }
    await writeGroups([...groups.values()]);
  }

  let fresh = options.fresh === true;
  const relay = new SnapshotRelay({
    name: RELAY,
    connect: async () => {
      const client = new pg.Client(migrator.options);
      await client.connect();
      return client;
    },
    publish: apply,
    idleMs,
    retryMs: 1000,
    log,
    ...(options.onError ? { onError: options.onError } : {}),
    beforePoll: async () => {
      if (fresh) {
        await dropAll(quit.signal);
        fresh = false;
      }
      await ensure();
      await rewriteTouched();
    },
    beforeSettle: async () => {
      await Promise.all([...rebuilds.values()].map((r) => r.run));
    },
    afterSettle: async () => {
      for (const [name, uid] of lastTask) {
        await applied(uid).catch((error: unknown) => options.onError?.(error));
        if (lastTask.get(name) === uid) lastTask.delete(name);
      }
    },
  });
  let stopped = false;
  relay.start();

  return {
    settle: () => relay.settle(),
    async stop() {
      stopped = true;
      quit.abort();
      await relay.stop();
      await Promise.all([...rebuilds.values()].map((r) => r.run));
    },
    drop: async () => {
      for (const name of INDEXES) await meili(index, 'DELETE', `/indexes/${indexUid(index, name)}`, undefined, AbortSignal.timeout(2_000)).catch(() => null);
    },
  };
}
