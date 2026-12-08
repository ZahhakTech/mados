// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { openChat, visitor, widget } from './attack-channels.ts';
import { OWNER, bootConversations, ok, rest, said, stored } from './attack-conversations.ts';

const LONG = 8 * 60_000;
const TAG = newId().slice(-5).toLowerCase();

const tally = { calls: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

let h: Harness;
beforeAll(async () => {
  h = await bootConversations();
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`CONVERSATIONS-HELD-SENDER ${JSON.stringify(tally)}`);
  await h?.close();
});

const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Send = () => Promise<Outcome>;

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
];
const ASKS = [
  'Hi, can I move my hygiene appointment to next week?',
  'Do you take new NHS patients?',
  'My crown came loose, is there an emergency slot today?',
  'How much is teeth whitening?',
  'Is there parking near the practice?',
  'Can my son come in with me for a check-up?',
  'Do you open on Saturdays?',
];

let met = 0;
let asked = 0;
const ask = () => `${ASKS[asked++ % ASKS.length]} (${TAG}-${asked})`;

async function patient(): Promise<string> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

let site: { key: string } | null = null;
async function practiceWidget(): Promise<{ key: string }> {
  site ??= await widget(h);
  return site;
}

const write = (key: string, token: string, body: string) => visitor(h).call('live-chat.visitor.write', { widgetKey: key, visitorToken: token, body });

interface Chat {
  key: string;
  token: string;
  contactId: string;
  thread: string;
}

async function chat(): Promise<Chat> {
  const { key } = await practiceWidget();
  const token = await openChat(h, key);
  const body = ask();
  ok(await write(key, token, body), 'the visitor writing');
  const [first] = await stored(h, body);
  if (!first) throw new Error('the first message was not stored');
  return { key, token, contactId: first.contact_id, thread: first.conversation_id };
}

async function previewMerge(keepId: string, mergeId: string): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId, mergeId }), 'previewing the merge').id;
}
const merge = (previewId: string): Send => () => rest(h, OWNER).call('contacts.merge.apply', { previewId });

const stalePreview = (o: Outcome) => !o.ok && o.error.code === 'invalid_input' && /changed since the preview/.test(String(o.error.message));

async function mergeAgainIfStale(o: Outcome, keepId: string, mergeId: string): Promise<boolean> {
  if (!stalePreview(o)) return false;
  ok(await merge(await previewMerge(keepId, mergeId))(), 'merging again after a fresh preview');
  return true;
}

async function burst(sends: readonly Send[], after: readonly number[] = []): Promise<Outcome[]> {
  tally.calls += sends.length;
  const out = await Promise.all(sends.map((s, i) => ((after[i] ?? 0) > 0 ? pause(after[i] ?? 0).then(s) : s())));
  for (const o of out) {
    expect(code(o), said(o)).not.toBe('internal');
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

async function lockWaits(): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0,
  );
}

async function waitersReach(n: number, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await lockWaits()) >= n) return true;
    await pause(20);
  }
  return false;
}

async function deadlocks(): Promise<number> {
  return deadlocksAtStart(h);
}

async function deadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
}

async function queuedOn(recordId: string, first: Send, second: Send): Promise<{ first: Outcome; second: Outcome; queued: boolean; deadlocks: number }> {
  const broken = await deadlocks();
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-held-sender' });
  admin.on('error', () => undefined);
  await admin.connect();
  let sent: { one: Promise<Outcome>; two: Promise<Outcome>; queued: boolean };
  try {
    await admin.query('BEGIN');
    const held = await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [recordId]);
    if (held.rowCount !== 1) throw new Error(`the administrator holds no Record ${recordId}`);
    const base = await lockWaits();
    const one = first();
    const firstWaits = await waitersReach(base + 1);
    const two = second();
    sent = { one, two, queued: firstWaits && (await waitersReach(base + 2)) };
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  tally.calls += 2;
  return { first: await sent.one, second: await sent.two, queued: sent.queued, deadlocks: await deadlocksSince(broken) };
}

interface Placed {
  contactId: string;
  threadId: string;
  contactLive: boolean;
  threadLive: boolean;
}

async function placed(body: string): Promise<Placed[]> {
  const { rows } = await h.pools.admin.query<{ contact_id: string; conversation_id: string; contact_deleted: Date | null; thread_deleted: Date | null; thread_contact: string }>(
    `SELECT m.contact_id, m.conversation_id, r.deleted_at AS contact_deleted, c.deleted_at AS thread_deleted, c.contact_id AS thread_contact FROM messages m
       JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id
       JOIN records r ON r.sub_account_id = m.sub_account_id AND r.id = c.contact_id
      WHERE m.body = $1 AND m.deleted_at IS NULL`,
    [body],
  );
  for (const r of rows) expect(r.thread_contact, `the message "${body}" is on its thread's Contact`).toBe(r.contact_id);
  return rows.map((r) => ({ contactId: r.contact_id, threadId: r.conversation_id, contactLive: r.contact_deleted === null, threadLive: r.thread_deleted === null }));
}

async function landedOnce(body: string): Promise<Placed> {
  const found = await placed(body);
  expect(found.length, `"${body}" is stored once`).toBe(1);
  const at = found[0] as Placed;
  expect({ contactLive: at.contactLive, threadLive: at.threadLive }, `"${body}" lands on a live thread of a live Contact`).toEqual({ contactLive: true, threadLive: true });
  return at;
}

async function handleOwner(thread: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ contact_id: string }>(
    `SELECT hd.contact_id FROM channel_handles hd
       JOIN messages m ON m.sub_account_id = hd.sub_account_id AND m.channel_account_id = hd.channel_account_id AND m.from_address = hd.handle
      WHERE m.conversation_id = $1 AND m.direction = 'inbound' LIMIT 1`,
    [thread],
  );
  return rows[0]?.contact_id ?? null;
}

async function trashed(id: string): Promise<boolean> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at != null;
}

async function liveThreadsOn(contactId: string): Promise<string[]> {
  return (await h.pools.admin.query<{ id: string }>('SELECT id FROM conversations WHERE contact_id = $1 AND deleted_at IS NULL ORDER BY id', [contactId])).rows.map((r) => r.id);
}

async function assignment(conversationId: string): Promise<{ contactId: string; assigneeId: string | null }> {
  const row = (await h.pools.admin.query<{ contact_id: string; assignee_id: string | null }>('SELECT contact_id, assignee_id FROM conversations WHERE id = $1', [conversationId])).rows[0];
  if (!row) throw new Error(`no conversation ${conversationId}`);
  return { contactId: row.contact_id, assigneeId: row.assignee_id };
}

async function follows(userId: string, recordId: string): Promise<boolean> {
  return ((await h.pools.admin.query('SELECT 1 FROM record_followers WHERE record_id = $1 AND user_id = $2', [recordId, userId])).rowCount ?? 0) > 0;
}

describe('a website visitor whose Contact the practice deleted (not merged)', () => {
  it(
    'writes again: one new Contact and one new thread, the handle re-pointed to it; a restore of the deleted Contact after leaves its old thread with it, and the next message goes to the new Contact',
    async () => {
      const c = await chat();
      ok(await rest(h, OWNER).call('contacts.delete', { id: c.contactId }), 'deleting the chat’s Contact');
      const again = ask();
      ok(await write(c.key, c.token, again), 'the visitor writing again');
      const at = await landedOnce(again);
      expect(at.contactId).not.toBe(c.contactId);
      expect(at.threadId).not.toBe(c.thread);
      expect(await handleOwner(c.thread)).toBe(at.contactId);
      ok(await rest(h, OWNER).call('contacts.restore', { id: c.contactId }), 'restoring the deleted Contact');
      expect(await liveThreadsOn(c.contactId), 'the restored Contact keeps its own thread').toEqual([c.thread]);
      const later = ask();
      ok(await write(c.key, c.token, later), 'the visitor writing after the restore');
      const next = await landedOnce(later);
      tally.natural['after a restore, the next message goes to'] = next.contactId === at.contactId ? 'the new Contact' : next.contactId === c.contactId ? 'the restored Contact' : 'a third Contact';
      expect({ contact: next.contactId, thread: next.threadId }).toEqual({ contact: at.contactId, thread: at.threadId });
      expect(await handleOwner(c.thread)).toBe(at.contactId);
    },
    LONG,
  );

  it(
    'two messages at once after the delete, over rounds: both stored once, on one new Contact and one thread, the handle naming it',
    async () => {
      const before = await deadlocks();
      for (let round = 0; round < 6; round++) {
        const c = await chat();
        ok(await rest(h, OWNER).call('contacts.delete', { id: c.contactId }), 'deleting the chat’s Contact');
        const [one, two] = [ask(), ask()];
        const [a, b] = OFFSETS[round % OFFSETS.length] ?? [0, 0];
        const out = await burst([() => write(c.key, c.token, one), () => write(c.key, c.token, two)], [a, b]);
        expect(out.map(code), `round ${round}: ${out.map(said).join(' / ')}`).toEqual(['ok', 'ok']);
        const [p, q] = [await landedOnce(one), await landedOnce(two)];
        expect({ contacts: new Set([p.contactId, q.contactId]).size, threads: new Set([p.threadId, q.threadId]).size }, `round ${round}: ${JSON.stringify([p, q])}`).toEqual({ contacts: 1, threads: 1 });
        expect(p.contactId).not.toBe(c.contactId);
        expect(await handleOwner(c.thread)).toBe(p.contactId);
      }
      const broken = await deadlocksSince(before);
      tally.natural['two messages after a delete, fired at once'] = JSON.stringify({ deadlocks: broken });
      expect(broken).toBe(0);
    },
    LONG,
  );

  it(
    'a message and a restore of the deleted Contact at once, over rounds: the message lands once on a live Contact the handle names, nothing on a Contact in the trash, no deadlock broken',
    async () => {
      const before = await deadlocks();
      const where: Record<string, number> = {};
      for (let round = 0; round < 6; round++) {
        const c = await chat();
        ok(await rest(h, OWNER).call('contacts.delete', { id: c.contactId }), 'deleting the chat’s Contact');
        const body = ask();
        const [a, b] = OFFSETS[round % OFFSETS.length] ?? [0, 0];
        const out = await burst([() => write(c.key, c.token, body), () => rest(h, OWNER).call('contacts.restore', { id: c.contactId })], [a, b]);
        expect(out.map(code), `round ${round}: ${out.map(said).join(' / ')}`).toEqual(['ok', 'ok']);
        const at = await landedOnce(body);
        const split = (await handleOwner(c.thread)) !== at.contactId;
        const key = `${at.contactId === c.contactId ? 'the restored Contact' : 'a new Contact'}${split ? ', the handle naming another' : ''}`;
        where[key] = (where[key] ?? 0) + 1;
      }
      const broken = await deadlocksSince(before);
      tally.natural['a message and a restore at once'] = JSON.stringify({ where, deadlocks: broken });
      expect({ split: Object.keys(where).filter((k) => k.includes('handle naming another')), deadlocks: broken }).toEqual({ split: [], deadlocks: 0 });
    },
    LONG,
  );

  async function deletedChat(): Promise<{ c: Chat; handle: string; body: string }> {
    const c = await chat();
    ok(await rest(h, OWNER).call('contacts.update', { id: c.contactId, firstName: 'Grace', lastName: 'Whitfield' }), 'naming the chat\u2019s Contact');
    ok(await rest(h, OWNER).call('contacts.delete', { id: c.contactId }), 'deleting the chat\u2019s Contact');
    const handle = (await h.pools.admin.query<{ from_address: string }>("SELECT from_address FROM messages WHERE conversation_id = $1 AND direction = 'inbound' LIMIT 1", [c.thread])).rows[0]?.from_address ?? '';
    return { c, handle, body: ask() };
  }

  async function madeFor(handle: string): Promise<string[]> {
    return (await h.pools.admin.query<{ id: string }>('SELECT id FROM contacts WHERE first_name = $1 ORDER BY id', [handle])).rows.map((r) => r.id);
  }

  it(
    "regression: driven: the visitor's message parked as it makes their new Contact while the deleted Contact is restored: the restore waits for the message; the message and the handle on the new Contact; the restored Contact live with its old thread",
    async () => {
      const { c, handle, body } = await deletedChat();
      const before = await deadlocks();
      const held = await holdWrite(h, 'contacts', { first_name: handle });
      let wrote: Promise<Outcome>;
      let restored: Promise<Outcome>;
      let restoreWaited: boolean;
      try {
        const base = await lockWaits();
        wrote = write(c.key, c.token, body);
        await held.reached("the visitor's message");
        restored = rest(h, OWNER).call('contacts.restore', { id: c.contactId });
        restoreWaited = await waitersReach(base + 1);
      } finally {
        await held.release();
      }
      const [w, r] = [await wrote, await restored];
      expect({ restoreWaited, wrote: code(w), restored: code(r) }, `${said(w)} / ${said(r)}`).toEqual({ restoreWaited: true, wrote: 'ok', restored: 'ok' });
      const at = await landedOnce(body);
      const made = await madeFor(handle);
      tally.natural['message parked making its new Contact while the old one is restored'] = JSON.stringify({ landedOnRestored: at.contactId === c.contactId, handleNamesRestored: (await handleOwner(c.thread)) === c.contactId, made: made.length });
      expect({ made, landedOn: at.contactId, handle: await handleOwner(c.thread) }).toEqual({ made: [at.contactId], landedOn: made[0], handle: made[0] });
      expect(await trashed(c.contactId), 'the restored Contact is live').toBe(false);
      expect(await liveThreadsOn(c.contactId), 'the restored Contact keeps its old thread').toEqual([c.thread]);
      expect(await deadlocksSince(before)).toBe(0);
    },
    LONG,
  );

  it(
    "driven the other way: the restore parked at its write of the Contact's identity row while the visitor writes: the message waits for the restore, then lands on the restored Contact; no new Contact made; the handle names the restored Contact",
    async () => {
      const { c, handle, body } = await deletedChat();
      const before = await deadlocks();
      const held = await holdWrite(h, 'records', { id: c.contactId });
      let restored: Promise<Outcome>;
      let wrote: Promise<Outcome>;
      let messageWaited: boolean;
      try {
        const base = await lockWaits();
        restored = rest(h, OWNER).call('contacts.restore', { id: c.contactId });
        await held.reached('the restore');
        wrote = write(c.key, c.token, body);
        messageWaited = await waitersReach(base + 1);
      } finally {
        await held.release();
      }
      const [r, w] = [await restored, await wrote];
      expect({ messageWaited, restored: code(r), wrote: code(w) }, `${said(r)} / ${said(w)}`).toEqual({ messageWaited: true, restored: 'ok', wrote: 'ok' });
      const at = await landedOnce(body);
      tally.natural['restore parked ahead of a message'] = JSON.stringify({ landedOnRestored: at.contactId === c.contactId, made: (await madeFor(handle)).length });
      expect({ landedOn: at.contactId, thread: at.threadId, made: await madeFor(handle), handle: await handleOwner(c.thread) }).toEqual({ landedOn: c.contactId, thread: c.thread, made: [], handle: c.contactId });
      expect(await deadlocksSince(before)).toBe(0);
    },
    LONG,
  );

  it(
    "the new Contact merged into a patient on file as the visitor writes again, over rounds: the message lands once on the kept patient; nothing live left on the new Contact; the handle names the patient",
    async () => {
      const before = await deadlocks();
      for (let round = 0; round < 6; round++) {
        const c = await chat();
        ok(await rest(h, OWNER).call('contacts.delete', { id: c.contactId }), 'deleting the chat’s Contact');
        const first = ask();
        ok(await write(c.key, c.token, first), 'the visitor writing again');
        const fresh = (await landedOnce(first)).contactId;
        const keep = await patient();
        const previewId = await previewMerge(keep, fresh);
        const body = ask();
        const [a, b] = OFFSETS[round % OFFSETS.length] ?? [0, 0];
        const out = await burst([() => write(c.key, c.token, body), merge(previewId)], [a, b]);
        expect(out.map(code), `round ${round}: ${out.map(said).join(' / ')}`).toEqual(['ok', 'ok']);
        expect((await landedOnce(body)).contactId, `round ${round}`).toBe(keep);
        expect(await liveThreadsOn(fresh)).toEqual([]);
        expect(await handleOwner(c.thread)).toBe(keep);
        expect(await liveThreadsOn(c.contactId), 'the deleted Contact keeps only its own thread').toEqual([c.thread]);
      }
      const broken = await deadlocksSince(before);
      tally.natural['merge of the new Contact vs a message'] = JSON.stringify({ deadlocks: broken });
      expect(broken).toBe(0);
    },
    LONG,
  );
});

const KIM = () => h.world.user('Kim').id;
const SAM = () => h.world.user('Sam').id;
const assign = (id: string, assigneeId: string | null): Send => () => rest(h, OWNER).call('conversations.assign', { id, assigneeId });

describe('conversations.assign against what else changes the conversation or its Contact', () => {
  it(
    "fired at once, over rounds: an assign and the visitor's message; an assign and a merge of the Contact; two assigns (Kim and Sam); an unassign and a merge: every call answers, the conversation keeps one assignee who follows its Contact, no deadlock broken",
    async () => {
      const before = await deadlocks();
      const facts: Record<string, number> = {};
      for (let round = 0; round < 4; round++) {
        const [a, b] = OFFSETS[round % OFFSETS.length] ?? [0, 0];
        {
          const c = await chat();
          const body = ask();
          const out = await burst([assign(c.thread, KIM()), () => write(c.key, c.token, body)], [a, b]);
          expect(out.map(code), out.map(said).join(' / ')).toEqual(['ok', 'ok']);
          await landedOnce(body);
          const now = await assignment(c.thread);
          expect(now.assigneeId).toBe(KIM());
          expect(await follows(KIM(), now.contactId), 'Kim follows the Contact').toBe(true);
        }
        {
          const c = await chat();
          const keep = await patient();
          const previewId = await previewMerge(keep, c.contactId);
          const out = await burst([assign(c.thread, KIM()), merge(previewId)], [a, b]);
          const again = await mergeAgainIfStale(out[1] as Outcome, keep, c.contactId);
          facts[`assign vs merge: merge previewed again ${again}`] = (facts[`assign vs merge: merge previewed again ${again}`] ?? 0) + 1;
          expect(out.map(code).map((x, i) => (i === 1 && again ? 'ok' : x)), out.map(said).join(' / ')).toEqual(['ok', 'ok']);
          const now = await assignment(c.thread);
          expect(now).toEqual({ contactId: keep, assigneeId: KIM() });
          const follows_ = await follows(KIM(), keep);
          facts[`assign vs merge: Kim follows the kept Contact ${follows_}`] = (facts[`assign vs merge: Kim follows the kept Contact ${follows_}`] ?? 0) + 1;
          expect(follows_, 'Kim follows the kept Contact').toBe(true);
        }
        {
          const c = await chat();
          const out = await burst([assign(c.thread, KIM()), assign(c.thread, SAM())], [a, b]);
          expect(out.map(code), out.map(said).join(' / ')).toEqual(['ok', 'ok']);
          const now = await assignment(c.thread);
          expect([KIM(), SAM()]).toContain(now.assigneeId);
          expect(await follows(now.assigneeId ?? '', now.contactId), 'the assignee follows the Contact').toBe(true);
          const last = (await h.pools.admin.query<{ after: { assignee_id?: string | null; assigneeId?: string | null } | null }>(
            `SELECT l.after FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
              WHERE l.record_id = $1 AND e.action = 'conversations.assign' ORDER BY l.version_after DESC LIMIT 1`,
            [c.thread],
          )).rows[0];
          expect(last?.after?.assignee_id ?? last?.after?.assigneeId ?? null, `the assignee is the one the later assign wrote: ${JSON.stringify(last?.after ?? null).slice(0, 300)}`).toBe(now.assigneeId);
        }
        {
          const c = await chat();
          ok(await assign(c.thread, KIM())(), 'assigning Kim');
          const keep = await patient();
          const previewId = await previewMerge(keep, c.contactId);
          const out = await burst([assign(c.thread, null), merge(previewId)], [a, b]);
          const again = await mergeAgainIfStale(out[1] as Outcome, keep, c.contactId);
          expect(out.map(code).map((x, i) => (i === 1 && again ? 'ok' : x)), out.map(said).join(' / ')).toEqual(['ok', 'ok']);
          expect(await assignment(c.thread)).toEqual({ contactId: keep, assigneeId: null });
        }
      }
      const broken = await deadlocksSince(before);
      tally.natural['assign races, fired at once'] = JSON.stringify({ facts, deadlocks: broken });
      expect(broken).toBe(0);
    },
    LONG,
  );

  it(
    "driven on the Contact's identity row: a merge queued ahead of an assign, an assign ahead of a merge, the visitor's message ahead of an assign and an assign ahead of the message: all answered, the assignment kept, no deadlock broken",
    async () => {
      const cases: { label: string; run: () => Promise<{ c: Chat; keep: string | null; body: string | null; met: Awaited<ReturnType<typeof queuedOn>> }> }[] = [
        {
          label: 'merge ahead of assign',
          run: async () => {
            const c = await chat();
            const keep = await patient();
            const previewId = await previewMerge(keep, c.contactId);
            return { c, keep, body: null, met: await queuedOn(c.contactId, merge(previewId), assign(c.thread, KIM())) };
          },
        },
        {
          label: 'assign ahead of merge',
          run: async () => {
            const c = await chat();
            const keep = await patient();
            const previewId = await previewMerge(keep, c.contactId);
            return { c, keep, body: null, met: await queuedOn(c.contactId, assign(c.thread, KIM()), merge(previewId)) };
          },
        },
        {
          label: 'message ahead of assign',
          run: async () => {
            const c = await chat();
            const body = ask();
            return { c, keep: null, body, met: await queuedOn(c.contactId, () => write(c.key, c.token, body), assign(c.thread, KIM())) };
          },
        },
        {
          label: 'assign ahead of message',
          run: async () => {
            const c = await chat();
            const body = ask();
            return { c, keep: null, body, met: await queuedOn(c.contactId, assign(c.thread, KIM()), () => write(c.key, c.token, body)) };
          },
        },
      ];
      for (const one of cases) {
        const { c, keep, body, met } = await one.run();
        if (one.label === 'assign ahead of merge' && keep !== null && (await mergeAgainIfStale(met.second, keep, c.contactId))) met.second = { ok: true, data: {}, operation: null };
        tally.natural[`driven: ${one.label}`] = JSON.stringify({ queued: met.queued, deadlocks: met.deadlocks, first: code(met.first), second: code(met.second) });
        expect({ queued: met.queued, first: code(met.first), second: code(met.second), deadlocks: met.deadlocks }, `${one.label}: ${said(met.first)} / ${said(met.second)}`).toEqual({
          queued: true,
          first: 'ok',
          second: 'ok',
          deadlocks: 0,
        });
        const now = await assignment(c.thread);
        expect(now, one.label).toEqual({ contactId: keep ?? c.contactId, assigneeId: KIM() });
        if (body !== null) await landedOnce(body);
      }
    },
    LONG,
  );
});

async function countedWrites(c: Chat, bodies: readonly string[], after: readonly number[]): Promise<{ outcomes: Outcome[] }> {
  return { outcomes: await burst(bodies.map((body) => () => write(c.key, c.token, body)), after) };
}

describe("a burst of a visitor's messages around merges of their Contact", () => {
  it(
    "five messages and a merge at once, and five messages with a merge of the Contact and a merge of the kept patient into a third, over rounds: every message answers ok (never 'being merged or deleted'), is stored once on a live Contact, all of them on the same Contact as the chat's threads",
    async () => {
      const before = await deadlocks();
      for (let round = 0; round < 4; round++) {
        const chained = round % 2 === 1;
        const c = await chat();
        const keep = await patient();
        const third = chained ? await patient() : null;
        const first = await previewMerge(keep, c.contactId);
        const second = third === null ? null : await previewMerge(third, keep);
        const bodies = [ask(), ask(), ask(), ask(), ask()];
        const offsets = [0, 3, 6, 9, 12];
        const merges: Send[] = [merge(first), ...(second === null ? [] : [merge(second)])];
        const [messages, merged] = await Promise.all([countedWrites(c, bodies, offsets), burst(merges, [5, 10])]);
        for (const o of messages.outcomes) expect(code(o), `round ${round}: ${said(o)}`).toBe('ok');
        expect(chained || (merged[0] as Outcome).ok, said(merged[0] as Outcome)).toBe(true);
        const firstRan = (merged[0] as Outcome).ok;
        const secondRan = merged[1] !== undefined && merged[1].ok;
        const finalContact = !firstRan ? c.contactId : secondRan && third !== null ? third : keep;
        for (const body of bodies) {
          const at = await landedOnce(body);
          expect(at.contactId, `round ${round}: "${body}"`).toBe(finalContact);
        }
        if (firstRan) expect(await liveThreadsOn(c.contactId)).toEqual([]);
        tally.natural[`burst round ${round}`] = JSON.stringify({ chained, firstMerge: code(merged[0] as Outcome), secondMerge: merged[1] === undefined ? null : code(merged[1]) });
      }
      const broken = await deadlocksSince(before);
      tally.natural['bursts around merges'] = JSON.stringify({ deadlocks: broken });
      expect(broken).toBe(0);
    },
    LONG,
  );
});
