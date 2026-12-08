// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { openChat, visitor, widget } from './attack-channels.ts';
import { OWNER, bootConversations, ok, rest, said, stored } from './attack-conversations.ts';

const LONG = 8 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const SETTLE_MS = 12_000;

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

let h: Harness;
beforeAll(async () => {
  h = await bootConversations();
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`CONVERSATIONS-LOCK-ORDER ${JSON.stringify(tally)}`);
  await h?.close();
});

const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Daniel', 'Park'],
  ['Amara', 'Osei'],
];
const ASKS = [
  'Hi, can I move my hygiene appointment to next week?',
  'Do you take new NHS patients?',
  'My crown came loose, is there an emergency slot today?',
  'How much is teeth whitening?',
  'Is there parking near the practice?',
  'Can my son come in with me for a check-up?',
];

let met = 0;
let asked = 0;
const ask = () => `${ASKS[asked++ % ASKS.length]} (${TAG}-${asked})`;

async function patient(): Promise<{ id: string; email: string }> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id: made.id, email };
}

let site: { key: string } | null = null;
async function practiceWidget(): Promise<{ key: string }> {
  site ??= await widget(h);
  return site;
}

const write = (key: string, token: string, body: string) => visitor(h).call('live-chat.visitor.write', { widgetKey: key, visitorToken: token, body });
const details = (key: string, token: string, email: string) => visitor(h).call('live-chat.visitor.details', { widgetKey: key, visitorToken: token, email });

interface Chat {
  key: string;
  token: string;
  contactId: string;
  threads: string[];
}

async function chatWith(threads: 1 | 2): Promise<Chat> {
  const { key } = await practiceWidget();
  const token = await openChat(h, key);
  const first = ask();
  ok(await write(key, token, first), 'the visitor writing');
  const [one] = await stored(h, first);
  if (!one) throw new Error('the first message was not stored');
  const chat: Chat = { key, token, contactId: one.contact_id, threads: [one.conversation_id] };
  if (threads === 1) return chat;
  ok(await rest(h, OWNER).call('conversations.delete', { ids: [one.conversation_id] }), 'deleting the first thread');
  const second = ask();
  ok(await write(key, token, second), 'the visitor writing again');
  const [two] = await stored(h, second);
  if (!two || two.conversation_id === one.conversation_id) throw new Error('the second message did not start a new thread');
  ok(await rest(h, OWNER).call('conversations.restore', { id: one.conversation_id }), 'restoring the first thread');
  chat.threads = [one.conversation_id, two.conversation_id];
  const newest = await h.pools.admin.query<{ id: string }>(
    'SELECT id FROM conversations WHERE contact_id = $1 AND post_id IS NULL AND deleted_at IS NULL ORDER BY last_activity_at DESC, id DESC',
    [chat.contactId],
  );
  const byId = await h.pools.admin.query<{ id: string }>('SELECT id FROM conversations WHERE contact_id = $1 ORDER BY id', [chat.contactId]);
  expect({ newestFirst: newest.rows.map((r) => r.id), byId: byId.rows.map((r) => r.id) }, 'the setup').toEqual({ newestFirst: [two.conversation_id, one.conversation_id], byId: [one.conversation_id, two.conversation_id] });
  return chat;
}

async function previewMerge(keepId: string, mergeId: string): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId, mergeId }), 'previewing the merge').id;
}

type Send = () => Promise<Outcome>;

async function burst(what: string, sends: readonly [Send, Send], after: readonly [number, number]): Promise<{ outcomes: [Outcome, Outcome]; gaveWay: number }> {
  tally.calls += 2;
  const first = await Promise.all(sends.map((s, i) => ((after[i] ?? 0) > 0 ? pause(after[i] ?? 0).then(s) : s())));
  let gaveWay = 0;
  const outcomes = [] as Outcome[];
  for (const [i, s] of sends.entries()) {
    let outcome = first[i] as Outcome;
    for (let tries = 0; code(outcome) === 'operation_in_progress' && tries < 3; tries++) {
      gaveWay++;
      tally.gaveWay++;
      outcome = await s();
    }
    expect(code(outcome), `${what}: ${said(outcome)}`).not.toBe('internal');
    expect(code(outcome), `${what}: still gave way after three tries`).not.toBe('operation_in_progress');
    if (!outcome.ok) tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
    outcomes.push(outcome);
  }
  return { outcomes: outcomes as [Outcome, Outcome], gaveWay };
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

async function heldByAnother(conversationId: string): Promise<boolean> {
  const probe = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-conversations-probe' });
  probe.on('error', () => undefined);
  await probe.connect();
  try {
    await probe.query('BEGIN');
    await probe.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE NOWAIT', [conversationId]);
    return false;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return true;
    throw error;
  } finally {
    await probe.query('ROLLBACK').catch(() => undefined);
    await probe.end().catch(() => undefined);
  }
}

interface Met {
  first: Outcome;
  second: Outcome;
  queued: boolean;
  secondHeldProbed: boolean;
  deadlocks: number;
}

async function queuedOn(heldId: string, probedId: string, first: Send, second: Send, settle = false): Promise<Met> {
  if (settle) await pause(SETTLE_MS);
  const broken = await deadlocks();
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-conversations-lock-order' });
  admin.on('error', () => undefined);
  await admin.connect();
  let sent: { one: Promise<Outcome>; two: Promise<Outcome>; queued: boolean; probed: boolean };
  try {
    await admin.query('BEGIN');
    const held = await admin.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [heldId]);
    if (held.rowCount !== 1) throw new Error(`the administrator holds no conversation ${heldId}`);
    const base = await lockWaits();
    const one = first();
    const firstWaits = await waitersReach(base + 1);
    const two = second();
    const queued = firstWaits && (await waitersReach(base + 2));
    sent = { one, two, queued, probed: queued && (await heldByAnother(probedId)) };
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  tally.calls += 2;
  return { first: await sent.one, second: await sent.two, queued: sent.queued, secondHeldProbed: sent.probed, deadlocks: await deadlocksSince(broken) };
}

interface Thread {
  id: string;
  contactId: string;
  live: boolean;
}

async function threadsOf(ids: readonly string[]): Promise<Thread[]> {
  const { rows } = await h.pools.admin.query<{ id: string; contact_id: string; deleted_at: Date | null }>('SELECT id, contact_id, deleted_at FROM conversations WHERE id = ANY ($1::uuid[]) ORDER BY id', [[...ids]]);
  return rows.map((r) => ({ id: r.id, contactId: r.contact_id, live: r.deleted_at === null }));
}

async function handleOwner(threadId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ contact_id: string }>(
    `SELECT hd.contact_id FROM channel_handles hd
       JOIN messages m ON m.sub_account_id = hd.sub_account_id AND m.channel_account_id = hd.channel_account_id AND m.from_address = hd.handle
      WHERE m.conversation_id = $1 AND m.direction = 'inbound' LIMIT 1`,
    [threadId],
  );
  return rows[0]?.contact_id ?? null;
}

async function liveThreadsOn(contactId: string): Promise<string[]> {
  return (await h.pools.admin.query<{ id: string }>('SELECT id FROM conversations WHERE contact_id = $1 AND deleted_at IS NULL ORDER BY id', [contactId])).rows.map((r) => r.id);
}

async function messagesFollow(threadIds: readonly string[]): Promise<{ id: string; contact: string; thread: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; contact_id: string; thread_contact: string }>(
    `SELECT m.id, m.contact_id, c.contact_id AS thread_contact FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id
      WHERE m.conversation_id = ANY ($1::uuid[]) AND m.contact_id <> c.contact_id`,
    [[...threadIds]],
  );
  return rows.map((r) => ({ id: r.id, contact: r.contact_id, thread: r.thread_contact }));
}

async function driven(threads: 1 | 2, what: 'message' | 'details', mergeFirst: boolean, settle = false) {
  const chat = await chatWith(threads);
  const keep = await patient();
  const typed = await patient();
  const previewId = await previewMerge(keep.id, chat.contactId);
  const body = ask();
  const merge: Send = () => rest(h, OWNER).call('contacts.merge.apply', { previewId });
  const visitorCall: Send = what === 'message' ? () => write(chat.key, chat.token, body) : () => details(chat.key, chat.token, typed.email);
  const older = chat.threads[0] ?? '';
  const newer = chat.threads[1] ?? older;
  const run = mergeFirst ? await queuedOn(older, newer, merge, visitorCall, settle) : await queuedOn(older, newer, visitorCall, merge, settle);
  const label = `${mergeFirst ? 'merge' : what} queued ahead of ${mergeFirst ? what : 'the merge'} (${threads} thread${threads === 1 ? '' : 's'})`;
  tally.natural[label] = JSON.stringify({ queued: run.queued, secondHeldNewer: threads === 2 ? run.secondHeldProbed : null, deadlocks: run.deadlocks, first: code(run.first), second: code(run.second) });
  return { chat, keep, typed, body, run, label };
}

function answeredWithoutDeadlock(d: Awaited<ReturnType<typeof driven>>): void {
  expect({ queued: d.run.queued, first: code(d.run.first), second: code(d.run.second), deadlocks: d.run.deadlocks }, `${d.label}: ${said(d.run.first)} / ${said(d.run.second)}`).toEqual({
    queued: true,
    first: 'ok',
    second: 'ok',
    deadlocks: 0,
  });
}

async function messageOnKept(d: Awaited<ReturnType<typeof driven>>): Promise<void> {
  const kept = await stored(h, d.body);
  const threads = await threadsOf(kept.map((m) => m.conversation_id));
  expect({ messages: kept.map((m) => m.contact_id), threads: threads.map((t) => ({ contact: t.contactId, live: t.live })), onMerged: await liveThreadsOn(d.chat.contactId) }, d.label).toEqual({
    messages: [d.keep.id],
    threads: [{ contact: d.keep.id, live: true }],
    onMerged: [],
  });
}

describe("a website visitor writing again as the practice merges the chat's Contact into a patient on file", () => {
  it(
    'fired at once, rounds both ways round: both answer and the message is stored once, on the kept patient\'s thread; nothing left on the merged Contact; no deadlock broken',
    async () => {
      const before = await deadlocks();
      let gaveWay = 0;
      let stranded = 0;
      for (let round = 0; round < 6; round++) {
        const chat = await chatWith(2);
        const keep = await patient();
        const previewId = await previewMerge(keep.id, chat.contactId);
        const body = ask();
        const raced = await burst(
          `visitor write vs merge, round ${round}`,
          [() => write(chat.key, chat.token, body), () => rest(h, OWNER).call('contacts.merge.apply', { previewId })],
          OFFSETS[round % OFFSETS.length] ?? [0, 0],
        );
        gaveWay += raced.gaveWay;
        const [wrote, merged] = raced.outcomes;
        expect({ wrote: code(wrote), merged: code(merged) }, `${said(wrote)} / ${said(merged)}`).toEqual({ wrote: 'ok', merged: 'ok' });
        const kept = await stored(h, body);
        expect(kept.length, `the message "${body}" is stored once`).toBe(1);
        const thread = kept[0]?.conversation_id ?? '';
        expect(await messagesFollow([...new Set([...chat.threads, thread])])).toEqual([]);
        expect((await threadsOf(chat.threads)).map((t) => t.contactId), `round ${round}: the chat's threads follow the merge`).toEqual(chat.threads.map(() => keep.id));
        if (kept[0]?.contact_id !== keep.id) stranded++;
      }
      const broken = await deadlocksSince(before);
      tally.natural['visitor write vs merge, fired at once'] = JSON.stringify({ rounds: 6, gaveWay, strandedOnMerged: stranded, deadlocks: broken });
      expect({ gaveWay, stranded, deadlocks: broken }).toEqual({ gaveWay: 0, stranded: 0, deadlocks: 0 });
    },
    LONG,
  );

  it(
    "regression: driven, two threads: the merge queued on the visitor's older thread ahead of their next message: both answered, no deadlock broken",
    async () => {
      const d = await driven(2, 'message', true);
      answeredWithoutDeadlock(d);
    },
    LONG,
  );

  it(
    "regression: driven, two threads: the visitor's next message queued on their older thread ahead of the merge: both answered, the message carried to the kept patient, no deadlock broken",
    async () => {
      const d = await driven(2, 'message', false);
      answeredWithoutDeadlock(d);
      await messageOnKept(d);
    },
    LONG,
  );

  it(
    "regression: driven, one thread: the merge queued on the visitor's thread ahead of their next message: the message lands on the kept patient's thread, nothing live on the merged Contact",
    async () => {
      const d = await driven(1, 'message', true);
      answeredWithoutDeadlock(d);
      await messageOnKept(d);
    },
    LONG,
  );
});


describe("a website visitor typing another patient's email as the practice merges the chat's Contact into a third", () => {
  it(
    'fired at once, rounds both ways round: both answer; every thread of the chat ends on the patient whose email was typed, the handle with them; nothing live left on the merged Contact; every message on its thread\'s Contact',
    async () => {
      const before = await deadlocks();
      let gaveWay = 0;
      for (let round = 0; round < 6; round++) {
        const chat = await chatWith(2);
        const keep = await patient();
        const typed = await patient();
        const previewId = await previewMerge(keep.id, chat.contactId);
        const raced = await burst(
          `visitor details vs merge, round ${round}`,
          [() => details(chat.key, chat.token, typed.email), () => rest(h, OWNER).call('contacts.merge.apply', { previewId })],
          OFFSETS[round % OFFSETS.length] ?? [0, 0],
        );
        gaveWay += raced.gaveWay;
        const [typedIn, merged] = raced.outcomes;
        expect({ typed: code(typedIn), merged: code(merged) }, `${said(typedIn)} / ${said(merged)}`).toEqual({ typed: 'ok', merged: 'ok' });
        const all = await threadsOf(chat.threads);
        expect(all.map((t) => ({ contact: t.contactId, live: t.live })), `round ${round}`).toEqual(chat.threads.map(() => ({ contact: typed.id, live: true })));
        expect(await handleOwner(chat.threads[0] ?? '')).toBe(typed.id);
        expect(await liveThreadsOn(chat.contactId)).toEqual([]);
        expect(await messagesFollow(chat.threads)).toEqual([]);
      }
      const broken = await deadlocksSince(before);
      tally.natural['visitor details vs merge, fired at once'] = JSON.stringify({ rounds: 6, gaveWay, deadlocks: broken });
      expect({ gaveWay, deadlocks: broken }).toEqual({ gaveWay: 0, deadlocks: 0 });
    },
    LONG,
  );

  it(
    "regression: driven, one thread: the merge queued on the visitor's only thread ahead of the visitor typing another patient's email: both answered, no deadlock broken",
    async () => {
      const d = await driven(1, 'details', true);
      answeredWithoutDeadlock(d);
    },
    LONG,
  );

  it(
    "regression: driven, two threads: the merge queued on the older thread ahead of the visitor typing another patient's email: both answered, no deadlock broken",
    async () => {
      const d = await driven(2, 'details', true);
      answeredWithoutDeadlock(d);
    },
    LONG,
  );

  it(
    "driven, two threads: the visitor typing another patient's email queued on the older thread ahead of the merge: both answered, every thread on the typed patient, no deadlock broken",
    async () => {
      const d = await driven(2, 'details', false, true);
      answeredWithoutDeadlock(d);
      expect((await threadsOf(d.chat.threads)).map((t) => t.contactId)).toEqual(d.chat.threads.map(() => d.typed.id));
      expect(await handleOwner(d.chat.threads[0] ?? '')).toBe(d.typed.id);
    },
    LONG,
  );
});
