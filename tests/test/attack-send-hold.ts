// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { expect } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { holdWrite } from '../src/hold.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { fund, marketingReady } from './attack-email.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';

export { OWNER, code, ok, rest };
export const ADMIN = 'Acme Admin';
export const LONG = 8 * 60_000;
export const TAG = newId().slice(-5).toLowerCase();

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : JSON.stringify(o.error).slice(0, 400));
export type Send = () => Promise<Outcome>;
type Operation = Extract<Outcome, { ok: true }>['operation'];

export interface Tally {
  calls: number;
  refused: Record<string, number>;
  natural: Record<string, string>;
}
export const newTally = (): Tally => ({ calls: 0, refused: {}, natural: {} });

export async function bootSendHold(): Promise<Harness> {
  const h = await boot({ template: await acceptanceTemplate() });
  await fund(h);
  await marketingReady(h);
  return h;
}

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Omar', 'Haddad'],
  ['Ingrid', 'Larsen'],
];
let met = 0;

export interface Patient {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
}

export async function patient(h: Harness, extra: Record<string, unknown> = {}): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`);
  return { id: made.id, firstName, lastName, email };
}

export async function patients(h: Harness, n: number): Promise<Patient[]> {
  const out: Patient[] = [];
  for (let i = 0; i < n; i++) out.push(await patient(h));
  return out;
}

export const merge = (h: Harness, keepId: string, mergeId: string): Send => () => rest(h, OWNER).call('contacts.merge.apply', { keepId, mergeId });

export async function asOutcome(result: ReturnType<Harness['runtime']['run']>): Promise<Outcome> {
  const r = await result;
  return r.ok ? { ok: true, data: r.data, operation: (r as { operation?: Operation }).operation ?? null } : { ok: false, status: 400, error: r.error };
}

export const acmeSystem = (h: Harness, id: string): TenantContext => {
  const acme = h.world.subAccount('Acme');
  return { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id }, permissionVersion: 1 };
};

export function job(h: Harness, tool: string, input: Record<string, unknown>, operationId: string = newId()): Promise<Outcome> {
  return asOutcome(h.runtime.run(tool, input, { tenant: acmeSystem(h, tool), surface: 'workflow', operationId }));
}

export async function sentOnce(h: Harness, who: string, tool: string, input: Record<string, unknown>, operationId: string = newId()): Promise<Outcome> {
  const session = h.as(who, { subAccount: 'Acme' });
  const client = h.client.createToolClient({
    baseUrl: `https://${session.host}`,
    fetch: h.fetch,
    headers: async () => {
      const token = await session.token('rest');
      return token === null ? {} : { authorization: `Bearer ${token}` };
    },
    subAccountId: session.subAccountId,
    retries: 0,
  });
  try {
    const result = await client.callByName(tool, input, { operationId });
    return { ok: true, data: result.data, operation: result.operation };
  } catch (error) {
    if (error instanceof h.client.ToolCallError) return { ok: false, status: error.status, error: error.error };
    throw error;
  }
}

export async function burst(tally: Tally, sends: readonly Send[], after: readonly number[] = []): Promise<Outcome[]> {
  tally.calls += sends.length;
  const out = await Promise.all(sends.map((s, i) => ((after[i] ?? 0) > 0 ? pause(after[i] ?? 0).then(s) : s())));
  for (const o of out) {
    expect(code(o), said(o)).not.toBe('internal');
    expect(code(o), `a caller is told to try again: ${said(o)}`).not.toBe('operation_in_progress');
    if (!o.ok) tally.refused[o.error.code] = (tally.refused[o.error.code] ?? 0) + 1;
  }
  return out;
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 4],
  [4, 0],
  [0, 25],
];
export const offsets = (round: number): readonly number[] => OFFSETS[round % OFFSETS.length] ?? [0, 0];

export async function deadlockWindow(h: Harness): Promise<() => Promise<number>> {
  const before = await deadlocksAtStart(h);
  return async () => (await settledDeadlocks(h)) - before;
}

export async function lockWaits(h: Harness): Promise<number> {
  return (
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0
  );
}

export async function reach(count: () => Promise<number>, n: number, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await count()) >= n) return true;
    await pause(20);
  }
  return false;
}

export async function waitingBehind(h: Harness, pid: number, queryLike = '%'): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `WITH RECURSIVE behind(pid) AS (
       SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND $1::int = ANY (pg_blocking_pids(a.pid))
       UNION
       SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY (pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
     ) SELECT count(*)::int AS n FROM behind JOIN pg_stat_activity USING (pid) WHERE query LIKE $2`,
    [pid, queryLike],
  );
  return rows[0]?.n ?? 0;
}

export function inFlight(call: Promise<Outcome>): { call: Promise<Outcome>; answered: () => boolean } {
  let done = false;
  const mark = () => {
    done = true;
  };
  void call.then(mark, mark);
  return { call, answered: () => done };
}

async function adminClient(h: Harness): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-send-hold' });
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

export async function holdContact(h: Harness, contactId: string): Promise<{ pid: number; release: () => Promise<void> }> {
  const admin = await adminClient(h);
  await admin.query('BEGIN');
  await admin.query('SELECT id FROM records WHERE id = $1 FOR NO KEY UPDATE', [contactId]);
  const pid = (await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
  let open = true;
  return {
    pid,
    async release() {
      if (!open) return;
      open = false;
      await admin.query('COMMIT').catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

export interface Held {
  out: Outcome;
  blocked: boolean;
  answeredWhileHeld: boolean;
}

export async function whileHeld(h: Harness, contactId: string, call: Send, patience = 8_000): Promise<Held> {
  const hold = await holdContact(h, contactId);
  let blocked = false;
  let answeredWhileHeld: boolean;
  let running: ReturnType<typeof inFlight> | undefined;
  try {
    running = inFlight(call());
    const until = Date.now() + patience;
    while (Date.now() < until && !running.answered()) {
      if ((await waitingBehind(h, hold.pid)) > 0) {
        blocked = true;
        break;
      }
      await pause(20);
    }
    if (blocked) await pause(500);
    answeredWhileHeld = running.answered();
  } finally {
    await hold.release();
  }
  const out = await (running?.call ?? Promise.reject(new Error('the call was not sent')));
  expect(code(out), said(out)).not.toBe('internal');
  return { out, blocked, answeredWhileHeld };
}

export interface Met {
  first: Outcome;
  second: Outcome;
  waited: boolean;
  waiting?: string[];
}

export async function lockWaiters(h: Harness): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ q: string; behind: string | null }>(
    `SELECT left(regexp_replace(w.query, '\\s+', ' ', 'g'), 200) AS q,
            (SELECT left(regexp_replace(b.query, '\\s+', ' ', 'g'), 200) FROM pg_stat_activity b WHERE b.pid = ANY (pg_blocking_pids(w.pid)) LIMIT 1) AS behind
       FROM pg_stat_activity w WHERE w.datname = current_database() AND w.wait_event_type = 'Lock' AND w.wait_event IS DISTINCT FROM 'advisory'`,
  );
  return rows.map((r) => `${r.q} <- behind: ${r.behind ?? '?'}`);
}

export async function queuedOnContact(h: Harness, contactId: string, first: Send, second: Send): Promise<Met> {
  const hold = await holdContact(h, contactId);
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited: boolean;
  try {
    const base = await lockWaits(h);
    one = first();
    const firstWaits = await reach(() => lockWaits(h), base + 1);
    two = second();
    waited = firstWaits && (await reach(() => lockWaits(h), base + 2, 10_000));
  } finally {
    await hold.release();
  }
  const out = { first: await one, second: await two, waited };
  for (const o of [out.first, out.second]) expect(code(o), said(o)).not.toBe('internal');
  return out;
}

export async function parked(h: Harness, at: { table: string; match: Record<string, unknown> }, first: Send, second: Send, patience = 10_000): Promise<Met> {
  const held = await holdWrite(h, at.table, at.match);
  let one: Promise<Outcome>;
  let two: ReturnType<typeof inFlight>;
  let waited = false;
  let waiting: string[] = [];
  try {
    one = first();
    await held.reached('the first call');
    const base = await lockWaits(h);
    two = inFlight(second());
    const until = Date.now() + patience;
    while (!two.answered() && Date.now() < until) {
      if ((await lockWaits(h)) > base) {
        waited = !two.answered();
        waiting = await lockWaiters(h);
        break;
      }
      await pause(20);
    }
  } finally {
    await held.release();
  }
  const out = { first: await one, second: await two.call, waited, waiting };
  for (const o of [out.first, out.second]) expect(code(o), said(o)).not.toBe('internal');
  return out;
}

export async function count(h: Harness, sql: string, args: unknown[]): Promise<number> {
  return (await h.pools.admin.query<{ n: number }>(sql, args)).rows[0]?.n ?? 0;
}

export const messagesWith = (h: Harness, contactIds: readonly string[], marker: string) =>
  count(h, "SELECT count(*)::int AS n FROM messages WHERE contact_id = ANY ($1::uuid[]) AND direction = 'outbound' AND (body LIKE $2 OR coalesce(subject, '') LIKE $2)", [[...contactIds], `%${marker}%`]);

export const outboundOn = (h: Harness, contactIds: readonly string[]) =>
  count(h, "SELECT count(*)::int AS n FROM messages WHERE contact_id = ANY ($1::uuid[]) AND direction = 'outbound'", [[...contactIds]]);

export const conversationsOn = (h: Harness, contactId: string) => count(h, 'SELECT count(*)::int AS n FROM conversations WHERE contact_id = $1', [contactId]);

export async function trashed(h: Harness, id: string): Promise<boolean> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at != null;
}

export async function conversationOf(h: Harness, contactId: string): Promise<string> {
  const id = (await h.pools.admin.query<{ id: string }>('SELECT id FROM conversations WHERE contact_id = $1 ORDER BY id DESC LIMIT 1', [contactId])).rows[0]?.id;
  if (id === undefined) throw new Error(`no conversation for ${contactId}`);
  return id;
}
