// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { settledDeadlocks } from './attack-deadlocks.ts';
import { ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);

async function person(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await admin().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

async function waitingBehind(pid: number): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `WITH RECURSIVE behind(pid) AS (
       SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND $1::int = ANY (pg_blocking_pids(a.pid))
       UNION
       SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY (pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
     ) SELECT count(*)::int AS n FROM behind`,
    [pid],
  );
  return rows[0]?.n ?? 0;
}
async function untilBehind(pid: number, n: number): Promise<boolean> {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    if ((await waitingBehind(pid)) >= n) return true;
    await pause(20);
  }
  return false;
}

describe("a Contact merged while the dispatcher settles an email in the merged Contact's conversation", () => {
  const seen = { mergeQueued: false, settleQueued: false, merged: '', sent: 0, status: '', on: '', deadlocks: -1, errors: [] as string[] };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const who = await person('Rosa', 'Delgado');
    const keep = await person('Rosa', 'Delgado-Vance');
    const subject = `Your hygiene visit ${key('s')}`;
    ok(await admin().call('conversations.send', { contactId: who, channel: 'email', subject, body: 'See you on Thursday at 9:00.', scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }), 'scheduling the email');
    const { rows: conv } = await h.pools.admin.query<{ id: string }>('SELECT id FROM conversations WHERE contact_id = $1 ORDER BY id DESC LIMIT 1', [who]);
    const conversation = conv[0]?.id ?? '';
    const preview = ok<{ id: string }>(await admin().call('contacts.merge.preview', { keepId: keep, mergeId: who }), 'previewing the merge');
    const before = await settledDeadlocks(h);

    const holder = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-merge-dispatch' });
    holder.on('error', () => undefined);
    await holder.connect();
    let merging: Promise<Outcome> | undefined;
    let sending: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [conversation]);
      const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
      merging = admin().call('contacts.merge.apply', { previewId: preview.id });
      seen.mergeQueued = await untilBehind(pid, 1);
      await h.dispatch?.move(61 * MINUTE);
      sending = (h.dispatch?.settle() ?? Promise.resolve()).catch(() => undefined);
      seen.settleQueued = await untilBehind(pid, 2);
    } finally {
      await holder.query('COMMIT').catch(() => undefined);
      await holder.end().catch(() => undefined);
    }
    seen.merged = merging === undefined ? 'not sent' : code(await merging);
    if (sending !== undefined) await sending;
    await h.dispatch?.settle();
    seen.deadlocks = (await settledDeadlocks(h)) - before;
    seen.sent = h.fakes.email.sent.filter((m) => m.subject === subject).length;
    const { rows: msg } = await h.pools.admin.query<{ status: string; contact_id: string }>("SELECT status, contact_id::text FROM messages WHERE conversation_id = $1 AND direction = 'outbound' ORDER BY at DESC, id DESC LIMIT 1", [conversation]);
    seen.status = msg[0]?.status ?? '';
    seen.on = msg[0]?.contact_id === keep ? 'kept' : msg[0]?.contact_id === who ? 'merged away' : String(msg[0]?.contact_id);
    seen.errors = h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${String(JSON.stringify(e.error)).slice(0, 300)}`);
  }, 10 * 60_000);

  it('the scene: the merge queued on the conversation first and the settlement second; the merge went through, the email went once and its message moved to the kept Contact', () => {
    expect({ mergeQueued: seen.mergeQueued, settleQueued: seen.settleQueued, merged: seen.merged, sent: seen.sent, on: seen.on }, JSON.stringify(seen)).toEqual({
      mergeQueued: true,
      settleQueued: true,
      merged: 'ok',
      sent: 1,
      on: 'kept',
    });
  });
  it('regression: driven: a merge queued ahead of the dispatcher settling an email in the merged Contact\'s conversation: no deadlock broken', () => {
    expect({ deadlocks: seen.deadlocks, status: seen.status }, JSON.stringify(seen)).toEqual({ deadlocks: 0, status: 'sent' });
  });
});
