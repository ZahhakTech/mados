// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { appendAction, applyOnce, SnapshotRelay, uuidv7, type OutboxEvent, type TenantContext } from '@mados/outbox';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloneTemplate, dropDatabase, endPool, type DatabaseTarget } from '../src/index.ts';

const ROOT = workspaceRoot();
const RUNS = [
  { seed: 1, batchSize: 1, saveEmptyEveryMs: 0 },
  { seed: 2, batchSize: 2, saveEmptyEveryMs: 1_000_000 },
  { seed: 3, batchSize: 3, saveEmptyEveryMs: 2 },
  { seed: 4, batchSize: 2, saveEmptyEveryMs: 0 },
];
const STEPS = 300;
const MAX_TXNS = 20;

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Snapshot {
  xmin: bigint;
  xmax: bigint;
  xip: bigint[];
}

interface Position {
  base: Snapshot;
  hasTarget: boolean;
  target: Snapshot;
  after: [bigint, number];
}

const BEGINNING: Snapshot = { xmin: 3n, xmax: 3n, xip: [] };

function snapshot(text: string): Snapshot {
  const m = /^(\d+):(\d+):([\d,]*)$/.exec(text);
  if (!m) throw new Error(`not a pg_snapshot: ${text}`);
  return { xmin: BigInt(m[1] ?? ''), xmax: BigInt(m[2] ?? ''), xip: m[3] ? m[3].split(',').map((x) => BigInt(x)) : [] };
}

function position(base: string, target: string | null, afterTxid: string, afterSeq: string): Position {
  return {
    base: snapshot(base),
    hasTarget: target !== null,
    target: target === null ? BEGINNING : snapshot(target),
    after: [BigInt(afterTxid), Number(afterSeq)],
  };
}

type Uid = [number, number];

type Step =
  | { op: 'begin'; txn: number; xid: bigint }
  | { op: 'insert'; txn: number; k: number; xid: bigint; seq: number }
  | { op: 'commit' | 'abort'; txn: number }
  | { op: 'connect' | 'save'; pos: Position }
  | { op: 'poll'; target: Snapshot; rows: Uid[] }
  | { op: 'publish'; uid: Uid }
  | { op: 'publishFail' | 'nosave' | 'crash' }
  | { op: 'deliver'; uid: Uid; applied: boolean; ack: boolean };

type Fault = 'none' | 'before-poll' | 'publish-fail' | 'kill-in-publish' | 'before-save' | 'after-save';

class Injected extends Error {}

interface PollRow {
  target: string;
  txid: string | null;
  seq: string | null;
  event_id: string | null;
}

interface Writer {
  txn: number;
  client: pg.Client;
  planned: number;
  written: number;
  xid: bigint;
}

interface Recorded {
  header: { batchSize: number; writes: number[]; seed: number; saveEmptyEveryMs: number; steps: number };
  steps: Step[];
  committed: string[];
  processed: Set<string>;
  faults: Record<Exclude<Fault, 'none'> | 'terminate' | 'kill', number>;
}

const ctx: TenantContext = {
  accountId: uuidv7(),
  subAccountId: uuidv7(),
  principal: { kind: 'system', id: 'outbox-trace' },
  permissionVersion: 1,
};

async function record(db: DatabaseTarget, run: (typeof RUNS)[number], forgetsRunning = false): Promise<Recorded> {
  const rng = random(run.seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const steps: Step[] = [];
  const uids = new Map<string, Uid>();
  const uidOf = (eventId: string): Uid => {
    const uid = uids.get(eventId);
    if (!uid) throw new Error(`event ${eventId} was not written by this run`);
    return uid;
  };
  const writes: number[] = [];
  const writers: Writer[] = [];
  const committed: string[] = [];
  const pending = new Map<number, string[]>();
  const faults: Recorded['faults'] = { 'before-poll': 0, 'publish-fail': 0, 'kill-in-publish': 0, 'before-save': 0, 'after-save': 0, terminate: 0, kill: 0 };

  const relayName = `trace-${run.seed}`;
  const appName = `outbox-trace-relay-${run.seed}`;
  let relay: SnapshotRelay | null = null;
  let connected = false;
  let fault: Fault = 'none';
  let failAt = 0;
  let killed = false;
  let polled = false;
  let saved = false;
  const broker = new Map<string, OutboxEvent>();
  const processed = new Set<string>();

  const crash = () => {
    steps.push({ op: 'crash' });
    connected = false;
  };

  type Query = (...args: unknown[]) => Promise<pg.QueryResult>;
  const watch = (client: pg.Client): pg.Client => {
    const query = client.query.bind(client) as Query;
    const watched: Query = async (...args) => {
      const text = typeof args[0] === 'string' ? args[0] : '';
      const params = (args[1] as unknown[] | undefined) ?? [];
      if (text.startsWith('WITH t AS MATERIALIZED')) {
        if (fault === 'before-poll') {
          crash();
          throw new Injected('crashed before the poll');
        }
        let result: pg.QueryResult;
        try {
          result = await (forgetsRunning ? query(text, ['{}', ...params.slice(1)]) : query(...args));
        } catch (error) {
          crash();
          throw error;
        }
        const rows = result.rows as PollRow[];
        const target = rows[0]?.target;
        if (target === undefined) throw new Error('the poll returned no row');
        const found = rows.filter((row) => row.txid !== null);
        steps.push({ op: 'poll', target: snapshot(target), rows: found.map((row) => uidOf(row.event_id ?? '')) });
        polled = true;
        return result;
      }
      if (text.startsWith('UPDATE outbox_relay_positions')) {
        if (fault === 'before-save') {
          crash();
          throw new Injected('crashed before saving');
        }
        let result: pg.QueryResult;
        try {
          result = await query(...args);
        } catch (error) {
          crash();
          throw error;
        }
        steps.push({ op: 'save', pos: position(String(params[1]), (params[2] as string | null) ?? null, String(params[3]), String(params[4])) });
        saved = true;
        if (fault === 'after-save') {
          crash();
          throw new Injected('crashed after saving');
        }
        return result;
      }
      if (text.includes('FROM outbox_relay_positions WHERE relay')) {
        const result = await query(...args);
        const row = result.rows[0] as { base: string; target: string | null; after_txid: string; after_seq: string } | undefined;
        if (!row) throw new Error('no saved position');
        steps.push({ op: 'connect', pos: position(row.base, row.target, row.after_txid, row.after_seq) });
        connected = true;
        return result;
      }
      return query(...args);
    };
    return new Proxy(client, {
      get(target, key, receiver) {
        return key === 'query' ? watched : (Reflect.get(target, key, receiver) as unknown);
      },
    });
  };

  const newRelay = () =>
    new SnapshotRelay({
      name: relayName,
      batchSize: run.batchSize,
      saveEmptyEveryMs: run.saveEmptyEveryMs,
      connect: async () => {
        const client = new pg.Client({ connectionString: db.migrator, application_name: appName });
        await client.connect();
        return watch(client);
      },
      publish: (events) => {
        for (let i = 0; i <= events.length; i++) {
          if (i === failAt && fault === 'publish-fail') {
            steps.push({ op: 'publishFail' });
            return Promise.reject(new Injected('the broker refused the batch'));
          }
          if (i === failAt && fault === 'kill-in-publish') {
            killed = true;
            crash();
            return Promise.reject(new Injected('killed while publishing'));
          }
          const event = events[i];
          if (!event) break;
          broker.set(event.eventId, event);
          steps.push({ op: 'publish', uid: uidOf(event.eventId) });
        }
        return Promise.resolve();
      },
    });

  const poll = async (injected: Fault): Promise<boolean> => {
    relay ??= newRelay();
    fault = injected;
    failAt = Math.floor(rng() * (run.batchSize + 1));
    killed = false;
    polled = false;
    saved = false;
    try {
      const result = await relay.pollOnce();
      if (result.state !== 'published') throw new Error('the relay is on standby, but it is the only one');
      if (polled && !saved) steps.push({ op: 'nosave' });
      if (result.count > 0 && !saved) throw new Error('the relay published a batch without saving its position');
      return result.caughtUp;
    } catch (error) {
      if (killed) {
        await relay.close();
        relay = null;
      }
      if (error instanceof Injected || (error instanceof Error && /terminat|Connection|not queryable/i.test(error.message))) return false;
      throw error;
    } finally {
      fault = 'none';
    }
  };

  const consumer = new pg.Pool({ connectionString: db.migrator, max: 2 });
  const deliver = async (ack: boolean) => {
    const eventId = pick([...broker.keys()]);
    const event = broker.get(eventId);
    if (!event) return;
    const result = await applyOnce(consumer, 'trace-consumer', event, async (tx) => {
      await tx.query('INSERT INTO trace_applied (event_id) VALUES ($1)', [event.eventId]);
    });
    if (ack) broker.delete(eventId);
    processed.add(eventId);
    steps.push({ op: 'deliver', uid: uidOf(eventId), applied: result === 'applied', ack });
  };

  const begin = async () => {
    const txn = writes.length + 1;
    writes.push(0);
    const client = new pg.Client({ connectionString: db.migrator });
    await client.connect();
    await client.query('BEGIN');
    const { rows } = await client.query<{ xid: string }>('SELECT pg_current_xact_id()::text AS xid');
    const xid = BigInt(rows[0]?.xid ?? '0');
    writers.push({ txn, client, planned: 1 + Math.floor(rng() * 3), written: 0, xid });
    pending.set(txn, []);
    steps.push({ op: 'begin', txn, xid });
  };
  const insert = async (w: Writer) => {
    const k = w.written + 1;
    const recorded = await appendAction(w.client, ctx, {
      action: 'trace.event',
      actionClass: 'irreversible',
      lines: [],
      events: [{ type: 'trace.happened', schemaVersion: 1, data: { txn: w.txn, k } }],
    });
    const eventId = recorded.eventIds[0] ?? '';
    const { rows } = await w.client.query<{ txid: string; seq: string }>('SELECT txid::text AS txid, seq::text AS seq FROM outbox_events WHERE event_id = $1', [eventId]);
    const row = rows[0];
    if (!row || BigInt(row.txid) !== w.xid) throw new Error('the event was not written by its own transaction');
    uids.set(eventId, [w.txn, k]);
    pending.get(w.txn)?.push(eventId);
    w.written = k;
    writes[w.txn - 1] = k;
    steps.push({ op: 'insert', txn: w.txn, k, xid: w.xid, seq: Number(row.seq) });
  };
  const finish = async (w: Writer, commit: boolean) => {
    await w.client.query(commit ? 'COMMIT' : 'ROLLBACK');
    await w.client.end();
    writers.splice(writers.indexOf(w), 1);
    if (commit) committed.push(...(pending.get(w.txn) ?? []));
    steps.push({ op: commit ? 'commit' : 'abort', txn: w.txn });
  };

  try {
    for (let i = 0; i < STEPS; i++) {
      const moves: [number, () => Promise<unknown>][] = [];
      if (writes.length < MAX_TXNS && writers.length < 3) moves.push([2, begin]);
      for (const w of writers) {
        if (w.written < w.planned) moves.push([3, () => insert(w)]);
        if (w.written === w.planned) moves.push([2, () => finish(w, true)]);
        moves.push([0.15, () => finish(w, false)]);
      }
      moves.push([4, () => poll('none')]);
      for (const f of ['before-poll', 'publish-fail', 'kill-in-publish', 'before-save', 'after-save'] as const) {
        moves.push([
          0.25,
          () => {
            faults[f]++;
            return poll(f);
          },
        ]);
      }
      if (connected) {
        moves.push([
          0.3,
          async () => {
            faults.terminate++;
            await consumer.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [appName]);
          },
        ]);
      }
      if (relay) {
        moves.push([
          0.3,
          async () => {
            faults.kill++;
            if (connected) crash();
            await relay?.close();
            relay = null;
          },
        ]);
      }
      if (broker.size > 0) moves.push([2, () => deliver(rng() < 0.75)], [0.5, () => deliver(false)]);
      const total = moves.reduce((sum, [w]) => sum + w, 0);
      let r = rng() * total;
      const move = moves.find(([w]) => (r -= w) < 0) ?? moves[moves.length - 1];
      await move?.[1]();
    }

    for (const w of [...writers]) await finish(w, w.written === w.planned || rng() < 0.8);
    let caughtUp = false;
    for (let i = 0; i < 200 && !caughtUp; i++) caughtUp = await poll('none');
    if (!caughtUp) throw new Error('the relay did not catch up');
    while (broker.size > 0) await deliver(true);
  } finally {
    for (const w of writers) await w.client.end().catch(() => undefined);
    await (relay as SnapshotRelay | null)?.close();
    await endPool(consumer);
  }

  return {
    header: { batchSize: run.batchSize, writes, seed: run.seed, saveEmptyEveryMs: run.saveEmptyEveryMs, steps: steps.length },
    steps,
    committed,
    processed,
    faults,
  };
}

function ndjson(run: Recorded, commit: string): string {
  const xids: bigint[] = [];
  const snap = (s: Snapshot) => xids.push(s.xmin, s.xmax, ...s.xip);
  const pos = (p: Position) => {
    snap(p.base);
    snap(p.target);
    xids.push(p.after[0]);
  };
  for (const s of run.steps) {
    if (s.op === 'begin' || s.op === 'insert') xids.push(s.xid);
    if (s.op === 'connect' || s.op === 'save') pos(s.pos);
    if (s.op === 'poll') snap(s.target);
  }
  const real = xids.filter((x) => x > 3n);
  const lowest = real.reduce((a, b) => (b < a ? b : a), real[0] ?? 13n);
  const shift = lowest - 10n;
  const x = (v: bigint) => Number(v > 3n ? v - shift : v);
  const s = (v: Snapshot) => ({ xmin: x(v.xmin), xmax: x(v.xmax), xip: v.xip.map(x) });
  const p = (v: Position) => ({ base: s(v.base), hasTarget: v.hasTarget, target: s(v.target), after: [x(v.after[0]), v.after[1]] });
  const lines = run.steps.map((step) => {
    switch (step.op) {
      case 'begin':
        return { ...step, xid: x(step.xid) };
      case 'insert':
        return { ...step, xid: x(step.xid) };
      case 'connect':
      case 'save':
        return { op: step.op, pos: p(step.pos) };
      case 'poll':
        return { op: 'poll', target: s(step.target), rows: step.rows };
      default:
        return step;
    }
  });
  const xidOf = new Map<number, bigint>();
  let newest = 0n;
  let outOfOrderCommits = 0;
  for (const step of run.steps) {
    if (step.op === 'begin') xidOf.set(step.txn, step.xid);
    if (step.op !== 'commit') continue;
    const xid = xidOf.get(step.txn) ?? 0n;
    if (xid < newest) outOfOrderCommits++;
    if (xid > newest) newest = xid;
  }
  const header = { ...run.header, commit, xidShift: shift.toString(), faultsTried: run.faults, outOfOrderCommits };
  return `${[header, ...lines].map((line) => JSON.stringify(line)).join('\n')}\n`;
}

describe('the real relay, writers and applyOnce consumer follow the TLA+ model', () => {
  let db: DatabaseTarget;
  beforeAll(async () => {
    db = await cloneTemplate();
    const admin = new pg.Client({ connectionString: db.admin });
    await admin.connect();
    try {
      await admin.query('DELETE FROM outbox_events');
      await admin.query('CREATE TABLE trace_applied (event_id uuid NOT NULL)');
      await admin.query('GRANT INSERT, SELECT ON trace_applied TO mados_migrator');
    } finally {
      await admin.end();
    }
  });
  afterAll(async () => {
    if (db) await dropDatabase(db);
  });

  for (const run of RUNS) {
    it(`records run ${run.seed} under injected crashes, and TLC accepts every step of it`, async () => {
      const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
      const dirs = [path.join(ROOT, 'tests', '.check', 'outbox-traces')];
      const extra = process.env['OUTBOX_TRACE_DIR'];
      if (extra) dirs.push(path.resolve(ROOT, extra));
      const file = path.join(dirs[0] ?? '', `seed-${run.seed}.ndjson`);
      const admin = new pg.Pool({ connectionString: db.admin, max: 1 });
      try {
        await admin.query('DELETE FROM outbox_events');
        await admin.query('DELETE FROM trace_applied');
        const recorded = await record(db, run);

        expect(recorded.committed.filter((id) => !recorded.processed.has(id))).toEqual([]);
        const { rows } = await admin.query<{ n: string }>('SELECT count(*) AS n FROM trace_applied GROUP BY event_id HAVING count(*) > 1');
        expect(rows).toEqual([]);
        expect(recorded.steps.filter((s) => s.op === 'crash').length).toBeGreaterThan(2);
        expect(recorded.steps.filter((s) => s.op === 'deliver' && !s.applied).length).toBeGreaterThan(0);

        const text = ndjson(recorded, commit);
        for (const dir of dirs) {
          mkdirSync(dir, { recursive: true });
          writeFileSync(path.join(dir, `seed-${run.seed}.ndjson`), text);
        }
      } finally {
        await endPool(admin);
      }

      const tlc = validate([file]);
      expect(tlc.status, tlc.output).toBe(0);
      expect(tlc.output).toContain('PASS 1 TLA+ checks');
    });
  }

  it('catches a relay that forgets the transactions running at its last snapshot: TLC rejects its run', async () => {
    const admin = new pg.Pool({ connectionString: db.admin, max: 1 });
    let recorded: Recorded;
    try {
      await admin.query('DELETE FROM outbox_events');
      await admin.query('DELETE FROM trace_applied');
      recorded = await record(db, { seed: 5, batchSize: 2, saveEmptyEveryMs: 0 }, true);
    } finally {
      await endPool(admin);
    }
    expect(recorded.committed.filter((id) => !recorded.processed.has(id)).length).toBeGreaterThan(0);
    const dir = path.join(ROOT, 'tests', '.check', 'outbox-traces', 'broken');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'forgets-running.ndjson');
    writeFileSync(file, ndjson(recorded, 'broken relay'));
    const tlc = validate([file]);
    expect(tlc.status, tlc.output).toBe(1);
    expect(tlc.output).toMatch(/ERROR tla outbox\/trace\/forgets-running step \d+ is not a step of the model: \{"op":"poll"/);
  });
});

function validate(files: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'specs', 'tla', 'run.mjs'), 'trace', ...files], { cwd: ROOT, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}
