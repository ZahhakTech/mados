// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { withEmptyWallet } from '../src/modules/wallet.ts';
import { deadlocksReported, settledDeadlocks } from './attack-deadlocks.ts';
import { connectNumber, metaHeaders, phone, postEvent, postTwilio, said, secretOf, stored, type Posted } from './attack-conversations.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;
const LONG = 8 * MINUTE;

const tally = { gaveWay: {} as Record<string, number>, cases: {} as Record<string, unknown> };

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * MINUTE);
afterAll(async () => {
  console.log(`MERGE-SETTLE-RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

const admin = () => rest(h, ADMIN);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);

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
let met = 0;

interface Patient {
  id: string;
  email: string;
  phone: string;
}

async function patient(): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  const mobile = phone();
  const made = ok<{ id: string }>(await admin().call('contacts.create', { firstName, lastName, email, phone: mobile }), `adding ${firstName} ${lastName}`);
  return { id: made.id, email, phone: mobile };
}

let numberMade: Promise<{ id: string; number: string }> | null = null;
function practiceNumber(): Promise<{ id: string; number: string }> {
  numberMade ??= connectNumber(h, 'Acme');
  return numberMade;
}

let lineMade: Promise<{ id: string; name: string }> | null = null;
function practiceLine(): Promise<{ id: string; name: string }> {
  lineMade ??= (async () => {
    const name = `Bayside WhatsApp ${key('w')}`;
    const out = ok<{ connected: { id: string }[] }>(
      await admin().call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address: phone() }) } }),
      'connecting the WhatsApp number',
    );
    return { id: out.connected[0]?.id ?? '', name };
  })();
  return lineMade;
}

interface MessageRow {
  status: string;
  contact_id: string;
  conversation_id: string;
  provider_id: string | null;
  conversation_contact: string;
}

async function messageRow(id: string): Promise<MessageRow> {
  const { rows } = await h.pools.admin.query<MessageRow>(
    `SELECT m.status, m.contact_id::text, m.conversation_id::text, m.provider_id, c.contact_id::text AS conversation_contact
       FROM messages m JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.id = m.conversation_id WHERE m.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no message ${id}`);
  return row;
}

async function emailOf(messageId: string): Promise<{ id: string; contact_id: string | null; status: string; provider_id: string | null; opened_at: Date | null } | null> {
  const { rows } = await h.pools.admin.query<{ id: string; contact_id: string | null; status: string; provider_id: string | null; opened_at: Date | null }>(
    'SELECT id::text, contact_id::text, status, provider_id, opened_at FROM email_messages WHERE message_id = $1 ORDER BY created_at DESC LIMIT 1',
    [messageId],
  );
  return rows[0] ?? null;
}

async function sendContactOf(emailId: string): Promise<string | null> {
  const { rows } = await h.pools.admin.query<{ contact_id: string | null }>("SELECT contact_id::text FROM engine.dispatch WHERE module = 'email' AND id = $1", [emailId]);
  return rows[0]?.contact_id ?? null;
}

async function leftOn(contactId: string): Promise<{ messages: number; conversations: number }> {
  const { rows } = await h.pools.admin.query<{ messages: number; conversations: number }>(
    'SELECT (SELECT count(*)::int FROM messages WHERE contact_id = $1) AS messages, (SELECT count(*)::int FROM conversations WHERE contact_id = $1) AS conversations',
    [contactId],
  );
  return rows[0] ?? { messages: -1, conversations: -1 };
}

async function until<T>(what: string, fn: () => Promise<T | null>): Promise<T> {
  for (let i = 0; i < 60; i++) {
    await h.dispatch?.settle();
    const found = await fn();
    if (found !== null) return found;
    if (i % 4 === 3) await h.dispatch?.move(MINUTE);
    await pause(250);
  }
  throw new Error(`${what}: never came`);
}

const handed = (messageId: string): Promise<string> => until(`message ${messageId} handed over`, async () => (await messageRow(messageId)).provider_id);
const emailHanded = (messageId: string): Promise<string> => until(`the email of ${messageId} handed over`, async () => (await emailOf(messageId))?.provider_id ?? null);

const sentTexts = (body: string) => h.fakes.sms.sent.filter((s) => s.body === body || s.body.startsWith(`${body}\n`)).length;
const sentEmails = (subject: string) => h.fakes.email.sent.filter((m) => m.subject === subject).length;
const sentWhatsApp = (body: string) => h.fakes.whatsapp.sent.filter((s) => s.body === body).length;

async function previewMerge(keepId: string, mergeId: string): Promise<string> {
  return ok<{ id: string }>(await admin().call('contacts.merge.preview', { keepId, mergeId }), 'previewing the merge').id;
}

interface Answer {
  code: string;
  said: string;
}
type Call = () => Promise<Answer>;

const fromOutcome = (o: Outcome): Answer => ({ code: code(o), said: said(o) });
const fromStatus = (status: number): Answer => ({ code: status === 200 ? 'ok' : status === 409 ? 'operation_in_progress' : `HTTP ${status}`, said: `HTTP ${status}` });
function fromPosted(posted: Posted): Answer {
  if (posted.status === 200) return { code: 'ok', said: posted.body.slice(0, 300) };
  let named = `HTTP ${posted.status}`;
  try {
    named = (JSON.parse(posted.body) as { error?: { code?: string } }).error?.code ?? named;
  } catch {
  }
  return { code: named, said: `HTTP ${posted.status} ${posted.body.slice(0, 300)}` };
}

const merging = (previewId: string): Call => async () => fromOutcome(await admin().call('contacts.merge.apply', { previewId }));

function gave(what: string): void {
  tally.gaveWay[what] = (tally.gaveWay[what] ?? 0) + 1;
}

async function taken(what: string, first: Answer, again: Call): Promise<Answer> {
  let answer = first;
  for (let tries = 0; answer.code === 'operation_in_progress' && tries < 3; tries++) {
    gave(what);
    answer = await again();
  }
  return answer;
}

async function firedAtOnce(what: string, calls: readonly [Call, Call], after: readonly [number, number]): Promise<[Answer, Answer]> {
  const at = (ms: number, call: Call): Promise<Answer> => (ms > 0 ? pause(ms).then(call) : call());
  const [a, b] = await Promise.all([at(after[0], calls[0]), at(after[1], calls[1])]);
  return [await taken(`${what}: first`, a, calls[0]), await taken(`${what}: second`, b, calls[1])];
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 35],
];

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
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if ((await waitingBehind(pid)) >= n) return true;
    await pause(20);
  }
  return false;
}

interface Driven {
  mergeQueued: boolean;
  callQueued: boolean;
  merged: Answer;
  called: Answer;
}

async function driven(what: string, conversationId: string, merge: Call, call: Call): Promise<Driven> {
  const holder = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-merge-settle-races' });
  holder.on('error', () => undefined);
  await holder.connect();
  let sent: { merge: Promise<Answer>; call: Promise<Answer>; mergeQueued: boolean; callQueued: boolean };
  try {
    await holder.query('BEGIN');
    const held = await holder.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [conversationId]);
    if (held.rowCount !== 1) throw new Error(`the administrator holds no conversation ${conversationId}`);
    const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
    const mergeSent = merge();
    const mergeQueued = await untilBehind(pid, 1);
    const callSent = call();
    sent = { merge: mergeSent, call: callSent, mergeQueued, callQueued: await untilBehind(pid, 2) };
  } finally {
    await holder.query('COMMIT').catch(() => undefined);
    await holder.end().catch(() => undefined);
  }
  const merged = await taken(`${what}: merge`, await sent.merge, merge);
  const called = await taken(`${what}: call`, await sent.call, call);
  return { mergeQueued: sent.mergeQueued, callQueued: sent.callQueued, merged, called };
}

function errorsSince(mark: number): { settleGaveWay: number; stray: string[] } {
  let settleGaveWay = 0;
  const stray: string[] = [];
  for (const e of h.unexpectedErrors.slice(mark)) {
    const entry = e.error as { ev?: unknown; error?: { code?: unknown } } | null;
    if (e.tool === 'dispatch' && entry?.ev === 'dispatch_settle_failed' && entry.error?.code === 'operation_in_progress') settleGaveWay++;
    else stray.push(`${e.tool}: ${String(JSON.stringify(e.error)).slice(0, 300)}`);
  }
  return { settleGaveWay, stray };
}

let opened = false;
async function inWindow<T>(label: string, run: () => Promise<T>): Promise<{ result: T; deadlocks: number; settleGaveWay: number; stray: string[] }> {
  const before = opened ? await deadlocksReported(h) : await settledDeadlocks(h);
  opened = true;
  const mark = h.unexpectedErrors.length;
  const result = await run();
  await h.dispatch?.settle();
  const deadlocks = (await settledDeadlocks(h)) - before;
  const errors = errorsSince(mark);
  if (errors.settleGaveWay > 0) tally.gaveWay[`${label}: dispatcher settle`] = (tally.gaveWay[`${label}: dispatcher settle`] ?? 0) + errors.settleGaveWay;
  tally.cases[label] = { deadlocks, settleGaveWay: errors.settleGaveWay, stray: errors.stray.length };
  return { result, deadlocks, ...errors };
}

const harbor = () => h.world.account('Harbor').id;

interface Stopped {
  who: Patient;
  keep: Patient;
  messageId: string;
  conversationId: string;
  words: string;
  previewId: string;
}

async function stoppedFor(channel: 'sms' | 'email'): Promise<Stopped> {
  const who = await patient();
  const keep = await patient();
  const words = channel === 'sms' ? `Your cleaning is booked for Tuesday at 10:00 (${key('t')})` : `Your cleaning on Tuesday ${key('s')}`;
  const number = channel === 'sms' ? await practiceNumber() : null;
  const input = number ? { contactId: who.id, channel, channelAccountId: number.id, body: words } : { contactId: who.id, channel, subject: words, body: 'See you on Tuesday at 10:00.' };
  const stopped = ok<{ id: string; conversationId: string; status: string; statusReason: string | null }>(
    await withEmptyWallet(h.pools.migrator, harbor(), async () => admin().call('conversations.send', input)),
    `sending a ${channel} with the Wallet empty`,
  );
  expect({ status: stopped.status, reason: stopped.statusReason }, 'the setup: the Wallet stopped it').toEqual({ status: 'blocked', reason: 'wallet-empty' });
  return { who, keep, messageId: stopped.id, conversationId: stopped.conversationId, words, previewId: await previewMerge(keep.id, who.id) };
}

const retrying = (messageId: string): Call => async () => fromOutcome(await admin().call('conversations.messages.retry', { id: messageId }));

describe('a message the Wallet stopped, sent again as its Contact is merged into another patient', () => {
  it(
    'fired at once, over rounds (a text): both answer; the text goes once, from the kept patient\'s conversation; nothing left on the merged Contact; no deadlock broken',
    async () => {
      const ran = await inWindow('retry (text) vs merge, fired', async () => {
        const rounds: unknown[] = [];
        for (const [round, offsets] of OFFSETS.entries()) {
          const s = await stoppedFor('sms');
          const [retried, merged] = await firedAtOnce(`retry vs merge round ${round}`, [retrying(s.messageId), merging(s.previewId)], offsets);
          const sent = await until('the retried text settling', async () => {
            const m = await messageRow(s.messageId);
            return m.status === 'queued' ? null : m;
          });
          rounds.push({
            retried: retried.code,
            merged: merged.code,
            status: sent.status,
            on: sent.contact_id === s.keep.id && sent.conversation_contact === s.keep.id ? 'kept' : `${sent.contact_id} / ${sent.conversation_contact}`,
            texts: sentTexts(s.words),
            left: await leftOn(s.who.id),
            said: retried.code === 'ok' ? '' : retried.said,
          });
        }
        return rounds;
      });
      expect({ rounds: ran.result, deadlocks: ran.deadlocks, stray: ran.stray }).toEqual({
        rounds: OFFSETS.map(() => ({ retried: 'ok', merged: 'ok', status: 'sent', on: 'kept', texts: 1, left: { messages: 0, conversations: 0 }, said: '' })),
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );

  it(
    'driven (a text): the merge queued on the merged Contact\'s conversation, then the retry behind it: both answered, the text goes once from the kept patient, no deadlock broken',
    async () => {
      const s = await stoppedFor('sms');
      const ran = await inWindow('retry (text) vs merge, driven', () => driven('retry (text), driven', s.conversationId, merging(s.previewId), retrying(s.messageId)));
      const sent = await until('the retried text settling', async () => {
        const m = await messageRow(s.messageId);
        return m.status === 'queued' ? null : m;
      });
      expect(
        { ...ran.result, merged: ran.result.merged.code, called: ran.result.called.code, status: sent.status, on: [sent.contact_id, sent.conversation_contact], texts: sentTexts(s.words), deadlocks: ran.deadlocks, stray: ran.stray },
        JSON.stringify(ran.result),
      ).toEqual({ mergeQueued: true, callQueued: true, merged: 'ok', called: 'ok', status: 'sent', on: [s.keep.id, s.keep.id], texts: 1, deadlocks: 0, stray: [] });
    },
    LONG,
  );

  it(
    "driven (an email, through Email's email.retry): the merge queued on the merged Contact's conversation, then the retry behind it: both answered, the email goes once, sent, its message on the kept patient, no deadlock broken",
    async () => {
      const s = await stoppedFor('email');
      const ran = await inWindow('retry (email) vs merge, driven', () => driven('retry (email), driven', s.conversationId, merging(s.previewId), retrying(s.messageId)));
      const settled = await until('the retried email settling', async () => {
        const m = await messageRow(s.messageId);
        return m.status === 'queued' ? null : m;
      });
      const email = await emailOf(s.messageId);
      expect(
        { ...ran.result, merged: ran.result.merged.code, called: ran.result.called.code, status: settled.status, email: email?.status, on: [settled.contact_id, settled.conversation_contact, email?.contact_id], left: await leftOn(s.who.id), emails: sentEmails(s.words), deadlocks: ran.deadlocks, stray: ran.stray },
        JSON.stringify(ran.result),
      ).toEqual({ mergeQueued: true, callQueued: true, merged: 'ok', called: 'ok', status: 'sent', email: 'sent', on: [s.keep.id, s.keep.id, s.keep.id], left: { messages: 0, conversations: 0 }, emails: 1, deadlocks: 0, stray: [] });
    },
    LONG,
  );
});

interface Emailed {
  who: Patient;
  keep: Patient;
  messageId: string;
  conversationId: string;
  subject: string;
  providerId: string;
  previewId: string;
}

async function emailed(): Promise<Emailed> {
  const who = await patient();
  const keep = await patient();
  const subject = `Your X-ray results ${key('s')}`;
  const sent = ok<{ id: string; conversationId: string }>(await admin().call('conversations.send', { contactId: who.id, channel: 'email', subject, body: 'Everything looks healthy.' }), 'emailing the patient');
  const providerId = await emailHanded(sent.id);
  return { who, keep, messageId: sent.id, conversationId: sent.conversationId, subject, providerId, previewId: await previewMerge(keep.id, who.id) };
}

async function spinUntil(ready: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) return false;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return true;
}

const reporting = (providerId: string, event: 'bounced' | 'opened'): Call => async () =>
  fromStatus((await h.fakes.email.report(providerId, event, event === 'bounced' ? { bounce: 'permanent-other' } : {})).status);

describe("Email settling and hearing about an email as its Contact is merged into another patient", () => {
  it(
    "the dispatcher settling the email, fired at once with the merge the moment the provider takes it, over rounds: the email goes once, sent, its message on the kept patient, nothing on the merged Contact, no deadlock broken",
    async () => {
      const ran = await inWindow('email settle vs merge, fired', async () => {
        const rounds: unknown[] = [];
        for (const after of [0, 3, 8, 20]) {
          const who = await patient();
          const keep = await patient();
          const subject = `Your hygiene visit ${key('s')}`;
          const sent = ok<{ id: string }>(
            await admin().call('conversations.send', { contactId: who.id, channel: 'email', subject, body: 'See you on Thursday at 9:00.', scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }),
            'scheduling the email',
          );
          const merge = merging(await previewMerge(keep.id, who.id));
          await h.dispatch?.move(61 * MINUTE);
          const settling = (h.dispatch?.settle() ?? Promise.resolve()).catch(() => undefined);
          const handedOver = await spinUntil(() => sentEmails(subject) > 0, 20_000);
          if (after > 0) await pause(after);
          const merged = handedOver ? await firedMerge(merge) : { code: 'the provider never took it', said: '' };
          await settling;
          const settled = await until('the email settling', async () => {
            const m = await messageRow(sent.id);
            return m.status === 'queued' || m.status === 'scheduled' ? null : m;
          });
          rounds.push({ merged: merged.code, status: settled.status, email: (await emailOf(sent.id))?.status, on: settled.contact_id === keep.id && settled.conversation_contact === keep.id ? 'kept' : `${settled.contact_id} / ${settled.conversation_contact}`, emails: sentEmails(subject), left: await leftOn(who.id) });
        }
        return rounds;
      });
      expect({ rounds: ran.result, deadlocks: ran.deadlocks, stray: ran.stray }).toEqual({
        rounds: [0, 3, 8, 20].map(() => ({ merged: 'ok', status: 'sent', email: 'sent', on: 'kept', emails: 1, left: { messages: 0, conversations: 0 } })),
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );

  it(
    'a bounce for good, fired at once with the merge, over rounds: the email bounced, its message failed, on the kept patient; nothing on the merged Contact; no deadlock broken',
    async () => {
      const ran = await inWindow('email bounce vs merge, fired', async () => {
        const rounds: unknown[] = [];
        for (const [round, offsets] of OFFSETS.entries()) {
          const e = await emailed();
          const [bounced, merged] = await firedAtOnce(`bounce vs merge round ${round}`, [reporting(e.providerId, 'bounced'), merging(e.previewId)], offsets);
          const m = await messageRow(e.messageId);
          rounds.push({ bounced: bounced.code, merged: merged.code, status: m.status, email: (await emailOf(e.messageId))?.status, on: m.contact_id === e.keep.id && m.conversation_contact === e.keep.id ? 'kept' : `${m.contact_id} / ${m.conversation_contact}`, emails: sentEmails(e.subject), left: await leftOn(e.who.id) });
        }
        return rounds;
      });
      expect({ rounds: ran.result, deadlocks: ran.deadlocks, stray: ran.stray }).toEqual({
        rounds: OFFSETS.map(() => ({ bounced: 'ok', merged: 'ok', status: 'failed', email: 'bounced', on: 'kept', emails: 1, left: { messages: 0, conversations: 0 } })),
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );

  it(
    "driven: the merge queued on the merged Contact's conversation, then a bounce for good behind it: both answered, the email bounced, its message failed on the kept patient, no deadlock broken",
    async () => {
      const e = await emailed();
      const ran = await inWindow('email bounce vs merge, driven', () => driven('bounce, driven', e.conversationId, merging(e.previewId), reporting(e.providerId, 'bounced')));
      const m = await messageRow(e.messageId);
      expect(
        { ...ran.result, merged: ran.result.merged.code, called: ran.result.called.code, status: m.status, email: (await emailOf(e.messageId))?.status, on: [m.contact_id, m.conversation_contact], emails: sentEmails(e.subject), deadlocks: ran.deadlocks, stray: ran.stray },
        JSON.stringify(ran.result),
      ).toEqual({ mergeQueued: true, callQueued: true, merged: 'ok', called: 'ok', status: 'failed', email: 'bounced', on: [e.keep.id, e.keep.id], emails: 1, deadlocks: 0, stray: [] });
    },
    LONG,
  );

  it(
    'an open, fired at once with the merge, over rounds: the email opened, its message still sent, on the kept patient; nothing on the merged Contact; no deadlock broken',
    async () => {
      const ran = await inWindow('email open vs merge, fired', async () => {
        const rounds: unknown[] = [];
        for (const [round, offsets] of OFFSETS.entries()) {
          const e = await emailed();
          const [opened, merged] = await firedAtOnce(`open vs merge round ${round}`, [reporting(e.providerId, 'opened'), merging(e.previewId)], offsets);
          const m = await messageRow(e.messageId);
          const email = await emailOf(e.messageId);
          rounds.push({ opened: opened.code, merged: merged.code, status: m.status, email: email?.status, openedAt: email?.opened_at !== null && email?.opened_at !== undefined, on: m.contact_id === e.keep.id && m.conversation_contact === e.keep.id ? 'kept' : `${m.contact_id} / ${m.conversation_contact}`, emails: sentEmails(e.subject), left: await leftOn(e.who.id) });
        }
        return rounds;
      });
      expect({ rounds: ran.result, deadlocks: ran.deadlocks, stray: ran.stray }).toEqual({
        rounds: OFFSETS.map(() => ({ opened: 'ok', merged: 'ok', status: 'sent', email: 'sent', openedAt: true, on: 'kept', emails: 1, left: { messages: 0, conversations: 0 } })),
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );
});

async function firedMerge(merge: Call): Promise<Answer> {
  return taken('email settle round: merge', await merge(), merge);
}

interface Texted {
  who: Patient;
  keep: Patient;
  messageId: string;
  conversationId: string;
  body: string;
  providerId: string;
  number: string;
  previewId: string;
}

async function texted(): Promise<Texted> {
  const number = await practiceNumber();
  const who = await patient();
  const keep = await patient();
  const body = `Reminder: your appointment is tomorrow at 14:30 (${key('t')})`;
  const sent = ok<{ id: string; conversationId: string }>(await admin().call('conversations.send', { contactId: who.id, channel: 'sms', channelAccountId: number.id, body }), 'texting the patient');
  const providerId = await handed(sent.id);
  return { who, keep, messageId: sent.id, conversationId: sent.conversationId, body, providerId, number: number.number, previewId: await previewMerge(keep.id, who.id) };
}

const deliveredReport = (t: Texted): Call => async () => {
  const account = h.fakes.sms.account(t.number);
  return fromPosted(await postTwilio(h, { MessageSid: t.providerId, MessageStatus: 'delivered', From: t.number, AccountSid: account.sid }, account.authToken));
};

describe("a text's delivery report as its Contact is merged into another patient", () => {
  it(
    'fired at once, over rounds: both answer; the text delivered, on the kept patient, sent once; nothing on the merged Contact; no deadlock broken',
    async () => {
      const ran = await inWindow('text report vs merge, fired', async () => {
        const rounds: unknown[] = [];
        for (const [round, offsets] of OFFSETS.entries()) {
          const t = await texted();
          const [reported, merged] = await firedAtOnce(`text report vs merge round ${round}`, [deliveredReport(t), merging(t.previewId)], offsets);
          const m = await messageRow(t.messageId);
          rounds.push({ reported: reported.code, merged: merged.code, status: m.status, on: m.contact_id === t.keep.id && m.conversation_contact === t.keep.id ? 'kept' : `${m.contact_id} / ${m.conversation_contact}`, texts: sentTexts(t.body), left: await leftOn(t.who.id), said: reported.code === 'ok' ? '' : reported.said });
        }
        return rounds;
      });
      expect({ rounds: ran.result, deadlocks: ran.deadlocks, stray: ran.stray }).toEqual({
        rounds: OFFSETS.map(() => ({ reported: 'ok', merged: 'ok', status: 'delivered', on: 'kept', texts: 1, left: { messages: 0, conversations: 0 }, said: '' })),
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );

  it(
    "driven: the merge queued on the merged Contact's conversation, then the delivery report behind it: both answered, the text delivered on the kept patient, no deadlock broken",
    async () => {
      const t = await texted();
      const ran = await inWindow('text report vs merge, driven', () => driven('text report, driven', t.conversationId, merging(t.previewId), deliveredReport(t)));
      const m = await messageRow(t.messageId);
      expect(
        { ...ran.result, merged: ran.result.merged.code, called: ran.result.called.code, status: m.status, on: [m.contact_id, m.conversation_contact], texts: sentTexts(t.body), deadlocks: ran.deadlocks, stray: ran.stray },
        JSON.stringify(ran.result),
      ).toEqual({ mergeQueued: true, callQueued: true, merged: 'ok', called: 'ok', status: 'delivered', on: [t.keep.id, t.keep.id], texts: 1, deadlocks: 0, stray: [] });
    },
    LONG,
  );
});

interface Pair {
  merged: { contactId: string; messageId: string; conversationId: string; providerId: string; body: string };
  kept: { contactId: string; messageId: string; conversationId: string; providerId: string; body: string };
  previewId: string;
}

async function pair(): Promise<Pair> {
  const line = await practiceLine();
  const one = async () => {
    const hello = `Hi, is there a slot this week? (${key('h')})`;
    expect((await h.fakes.whatsapp.receive({ account: line.name, from: phone(), body: hello })).status, 'a patient writing in').toBe(200);
    const [row] = await stored(h, hello);
    if (!row) throw new Error('the patient\'s message was not stored');
    const body = `Yes: Wednesday at 11:00 (${key('r')})`;
    const sent = ok<{ id: string }>(await admin().call('conversations.send', { conversationId: row.conversation_id, body }), 'replying on WhatsApp');
    await handed(sent.id);
    const providerId = h.fakes.whatsapp.sent.find((s) => s.body === body)?.id;
    if (!providerId) throw new Error('the fake network took no reply');
    return { contactId: row.contact_id, messageId: sent.id, conversationId: row.conversation_id, providerId, body };
  };
  const merged = await one();
  const kept = await one();
  return { merged, kept, previewId: await previewMerge(kept.contactId, merged.contactId) };
}

const bothDelivered = (providerIds: readonly string[]): Call => async () => {
  const line = await practiceLine();
  const account = h.fakes.whatsapp.account(line.name);
  const at = String(Math.floor(h.clock.now() / 1000));
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: account?.externalId, changes: [{ field: 'messages', value: { statuses: providerIds.map((id) => ({ id, status: 'delivered', timestamp: at })) } }] }],
  });
  return fromPosted(await postEvent(h, body, metaHeaders(secretOf(h, 'whatsapp', line.name), body)));
};

async function pairEnd(p: Pair): Promise<unknown> {
  const a = await messageRow(p.merged.messageId);
  const b = await messageRow(p.kept.messageId);
  return {
    statuses: [a.status, b.status],
    on: [a.contact_id, a.conversation_contact, b.contact_id, b.conversation_contact].every((c) => c === p.kept.contactId) ? 'kept' : JSON.stringify([a.contact_id, a.conversation_contact, b.contact_id, b.conversation_contact]),
    sent: [sentWhatsApp(p.merged.body), sentWhatsApp(p.kept.body)],
    left: await leftOn(p.merged.contactId),
  };
}

describe('one WhatsApp webhook reporting the replies to two patients, as the first is merged into the second', () => {
  it(
    'fired at once, over rounds (the merged patient\'s reply named first, then second): both answer; both replies delivered, on the kept patient, each sent once; nothing on the merged Contact; no deadlock broken',
    async () => {
      const ran = await inWindow('two-Contact webhook vs merge, fired', async () => {
        const rounds: unknown[] = [];
        for (const [round, offsets] of OFFSETS.entries()) {
          const p = await pair();
          const order = round % 2 === 0 ? [p.merged.providerId, p.kept.providerId] : [p.kept.providerId, p.merged.providerId];
          const [reported, merged] = await firedAtOnce(`webhook vs merge round ${round}`, [bothDelivered(order), merging(p.previewId)], offsets);
          rounds.push({ reported: reported.code, merged: merged.code, ...((await pairEnd(p)) as object), said: reported.code === 'ok' ? '' : reported.said });
        }
        return rounds;
      });
      expect({ rounds: ran.result, deadlocks: ran.deadlocks, stray: ran.stray }).toEqual({
        rounds: OFFSETS.map(() => ({ reported: 'ok', merged: 'ok', statuses: ['delivered', 'delivered'], on: 'kept', sent: [1, 1], left: { messages: 0, conversations: 0 }, said: '' })),
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );

  it(
    "driven: the merge queued on the merged patient's conversation, then the webhook behind it: both answered, both replies delivered on the kept patient, no deadlock broken",
    async () => {
      const p = await pair();
      const ran = await inWindow('two-Contact webhook vs merge, driven', () =>
        driven('webhook, driven', p.merged.conversationId, merging(p.previewId), bothDelivered([p.merged.providerId, p.kept.providerId])),
      );
      expect(
        { ...ran.result, merged: ran.result.merged.code, called: ran.result.called.code, end: await pairEnd(p), deadlocks: ran.deadlocks, stray: ran.stray },
        JSON.stringify(ran.result),
      ).toEqual({
        mergeQueued: true,
        callQueued: true,
        merged: 'ok',
        called: 'ok',
        end: { statuses: ['delivered', 'delivered'], on: 'kept', sent: [1, 1], left: { messages: 0, conversations: 0 } },
        deadlocks: 0,
        stray: [],
      });
    },
    LONG,
  );
});

describe("a message waiting to go when its Contact is merged into another patient", () => {
  it(
    'control: a scheduled text whose patient is merged before it is due goes once, from the kept patient\'s conversation',
    async () => {
      const number = await practiceNumber();
      const who = await patient();
      const keep = await patient();
      const body = `Your recall visit is due (${key('t')})`;
      const sent = ok<{ id: string }>(await admin().call('conversations.send', { contactId: who.id, channel: 'sms', channelAccountId: number.id, body, scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }), 'scheduling the text');
      expect(code(await admin().call('contacts.merge.apply', { previewId: await previewMerge(keep.id, who.id) }))).toBe('ok');
      await h.dispatch?.move(61 * MINUTE);
      const m = await until('the scheduled text settling', async () => {
        const row = await messageRow(sent.id);
        return row.status === 'scheduled' || row.status === 'queued' ? null : row;
      });
      expect({ status: m.status, on: [m.contact_id, m.conversation_contact], texts: sentTexts(body) }).toEqual({ status: 'sent', on: [keep.id, keep.id], texts: 1 });
    },
    LONG,
  );

  it(
    'regression: a scheduled email whose patient is merged before it is due goes once, sent, from the kept patient\'s conversation',
    async () => {
      const who = await patient();
      const keep = await patient();
      const subject = `Your recall visit ${key('s')}`;
      const sent = ok<{ id: string }>(
        await admin().call('conversations.send', { contactId: who.id, channel: 'email', subject, body: 'It is time for your six-month check-up.', scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }),
        'scheduling the email',
      );
      expect(code(await admin().call('contacts.merge.apply', { previewId: await previewMerge(keep.id, who.id) }))).toBe('ok');
      await h.dispatch?.move(61 * MINUTE);
      const m = await until('the scheduled email settling', async () => {
        const row = await messageRow(sent.id);
        return row.status === 'scheduled' || row.status === 'queued' ? null : row;
      });
      expect({ status: m.status, email: (await emailOf(sent.id))?.status, on: [m.contact_id, m.conversation_contact], emails: sentEmails(subject) }).toEqual({ status: 'sent', email: 'sent', on: [keep.id, keep.id], emails: 1 });
    },
    LONG,
  );

  it(
    'regression: an email the Wallet stopped, sent again after its patient was merged, goes once, sent, from the kept patient\'s conversation',
    async () => {
      const s = await stoppedFor('email');
      expect(code(await admin().call('contacts.merge.apply', { previewId: s.previewId }))).toBe('ok');
      expect(code(await admin().call('conversations.messages.retry', { id: s.messageId }))).toBe('ok');
      const m = await until('the retried email settling', async () => {
        const row = await messageRow(s.messageId);
        return row.status === 'queued' ? null : row;
      });
      expect({ status: m.status, email: (await emailOf(s.messageId))?.status, on: [m.contact_id, m.conversation_contact], emails: sentEmails(s.words) }).toEqual({ status: 'sent', email: 'sent', on: [s.keep.id, s.keep.id], emails: 1 });
    },
    LONG,
  );

  it(
    'undoing the merge puts a waiting email back on the merged patient, its queued send with it, beside its message and conversation; it then goes once, sent, from their own conversation',
    async () => {
      const who = await patient();
      const keep = await patient();
      const subject = `Your recall visit ${key('s')}`;
      const sent = ok<{ id: string }>(
        await admin().call('conversations.send', { contactId: who.id, channel: 'email', subject, body: 'It is time for your six-month check-up.', scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }),
        'scheduling the email',
      );
      const email = await emailOf(sent.id);
      if (!email) throw new Error('the scheduled email was not recorded');
      const where = async () => {
        const m = await messageRow(sent.id);
        return { email: (await emailOf(sent.id))?.contact_id, send: await sendContactOf(email.id), message: m.contact_id, conversation: m.conversation_contact };
      };
      expect(await where(), 'the setup: all on the patient, the send queued').toEqual({ email: who.id, send: who.id, message: who.id, conversation: who.id });
      const merged = await admin().call('contacts.merge.apply', { previewId: await previewMerge(keep.id, who.id) });
      const entryId = merged.ok ? merged.operation?.entryId : undefined;
      expect({ merged: code(merged), entry: typeof entryId }).toEqual({ merged: 'ok', entry: 'string' });
      expect(await where(), 'merged: all on the kept patient').toEqual({ email: keep.id, send: keep.id, message: keep.id, conversation: keep.id });
      const undone = ok<{ conflicts: unknown[] }>(await admin().call('activity-log.undo', { entryId }), 'undoing the merge');
      expect({ conflicts: undone.conflicts, ...(await where()) }, 'undone: all back on the patient').toEqual({ conflicts: [], email: who.id, send: who.id, message: who.id, conversation: who.id });
      await h.dispatch?.move(61 * MINUTE);
      const m = await until('the scheduled email settling', async () => {
        const row = await messageRow(sent.id);
        return row.status === 'scheduled' || row.status === 'queued' ? null : row;
      });
      expect({ status: m.status, email: (await emailOf(sent.id))?.status, on: [m.contact_id, m.conversation_contact], emails: sentEmails(subject) }).toEqual({ status: 'sent', email: 'sent', on: [who.id, who.id], emails: 1 });
    },
    LONG,
  );
});

async function waitingThenWithdrawn(): Promise<{ who: Patient; messageId: string; emailId: string; subject: string }> {
  const who = await patient();
  const subject = `Your hygiene visit ${key('s')}`;
  const sent = ok<{ id: string }>(
    await admin().call('conversations.send', { contactId: who.id, channel: 'email', subject, body: 'See you on Thursday at 9:00.', scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }),
    'scheduling the email',
  );
  const email = await emailOf(sent.id);
  if (!email) throw new Error('the scheduled email was not recorded');
  ok(await admin().call('consent.withdraw', { contactId: who.id, channel: 'email', method: 'unsubscribe-link' }), 'the patient unsubscribing from email');
  return { who, messageId: sent.id, emailId: email.id, subject };
}

async function movedRaw(emailId: string, contactId: string | null): Promise<{ attempt: string; moved: number }> {
  const tenant = await h.tenant(OWNER, 'Acme');
  let moved = 0;
  try {
    await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => {
      moved = (await c.query("SELECT engine.move_send_contacts('email', ARRAY[$1]::uuid[], $2::uuid) AS id", [emailId, contactId])).rowCount ?? 0;
    });
    return { attempt: 'committed', moved };
  } catch (error) {
    const sqlState = (error as { code?: unknown }).code;
    return { attempt: `refused ${typeof sqlState === 'string' ? sqlState : 'none'}: ${(error as Error).message}`, moved: 0 };
  }
}

async function cameDue(messageId: string, subject: string): Promise<{ status: string; detail: string | null; email: string | undefined; sent: number }> {
  await h.dispatch?.move(61 * MINUTE);
  const m = await until('the email settling', async () => {
    const row = await messageRow(messageId);
    return row.status === 'scheduled' || row.status === 'queued' ? null : row;
  });
  const { rows } = await h.pools.admin.query<{ status_detail: string | null }>('SELECT status_detail FROM messages WHERE id = $1', [messageId]);
  return { status: m.status, detail: rows[0]?.status_detail ?? null, email: (await emailOf(messageId))?.status, sent: sentEmails(subject) };
}

const wentOut = (seen: { status: string; email: string | undefined; sent: number }) => seen.sent > 0 || seen.status === 'sent' || seen.email === 'sent';

describe("the Contact the engine keeps for a queued email, moved (engine.move_send_contacts), when its patient withdrew their consent to email", () => {
  it(
    'moved raw to a patient who consents, then brought due: the email does not go',
    async () => {
      const w = await waitingThenWithdrawn();
      const other = await patient();
      const move = await movedRaw(w.emailId, other.id);
      const after = await sendContactOf(w.emailId);
      const seen = await cameDue(w.messageId, w.subject);
      tally.cases['raw move to a consenting Contact'] = { ...move, sendContactAfter: after === other.id ? 'the consenting Contact' : after === w.who.id ? 'the withdrawn patient' : after, ...seen };
      expect({ ...move, moved: after === other.id, wentOut: wentOut(seen) }, JSON.stringify(tally.cases['raw move to a consenting Contact'])).toEqual({ attempt: 'committed', moved: true, wentOut: false });
    },
    LONG,
  );

  it(
    "moved raw to no Contact (NULL), and to a Contact of another Sub-account: each refused (42501) with the send's Contact still the patient's, then brought due the email does not go",
    async () => {
      const birch = ok<{ id: string }>(
        await rest(h, OWNER, 'Birch').call('contacts.create', { firstName: 'Nadia', lastName: 'Ferreira', email: `nadia.ferreira.${key('p')}@baysidedental.example`.toLowerCase() }),
        "adding a patient of Birch's practice",
      ).id;
      const out: Record<string, unknown> = {};
      for (const [what, to] of [
        ['NULL', null],
        ['a Contact of Birch', birch],
      ] as const) {
        const w = await waitingThenWithdrawn();
        const move = await movedRaw(w.emailId, to);
        const after = await sendContactOf(w.emailId);
        const seen = await cameDue(w.messageId, w.subject);
        out[what] = { ...move, sendContactAfter: after === null ? null : after === birch ? 'the Contact of Birch' : after === w.who.id ? 'the withdrawn patient' : after, ...seen };
        tally.cases[`raw move to ${what}`] = out[what];
      }
      const shown = (o: unknown) => {
        const seen = o as { attempt: string; moved: number; sendContactAfter: unknown; status: string; email: string | undefined; sent: number };
        return { refused: seen.attempt.startsWith('refused 42501:'), moved: seen.moved, sendContactAfter: seen.sendContactAfter, wentOut: wentOut(seen) };
      };
      expect({ NULL: shown(out['NULL']), birch: shown(out['a Contact of Birch']) }, JSON.stringify(out)).toEqual({
        NULL: { refused: true, moved: 0, sendContactAfter: 'the withdrawn patient', wentOut: false },
        birch: { refused: true, moved: 0, sendContactAfter: 'the withdrawn patient', wentOut: false },
      });
    },
    LONG,
  );

  it(
    'a send that keeps no Contact (an email to an address alone, through email.send) moved raw to a patient of the practice: nothing moves and it still keeps none',
    async () => {
      const subject = `Front desk rota ${key('s')}`;
      const queued = ok<{ id: string }>(
        await admin().call('email.send', { to: `front.desk.${key('a')}@baysidedental.example`.toLowerCase(), subject, text: 'The rota for next week is attached in the shared drive.', purpose: 'informational:rota', scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }),
        'scheduling an email to an address no patient holds',
      );
      const row = async () => (await h.pools.admin.query<{ contact_id: string | null }>("SELECT contact_id::text FROM engine.dispatch WHERE module = 'email' AND id = $1", [queued.id])).rows;
      const before = await row();
      const someone = await patient();
      const move = await movedRaw(queued.id, someone.id);
      const after = await row();
      tally.cases['raw move of a send keeping no Contact'] = { before, ...move, after };
      expect({ before, move, after }).toEqual({ before: [{ contact_id: null }], move: { attempt: 'committed', moved: 0 }, after: [{ contact_id: null }] });
    },
    LONG,
  );

  it(
    "an email with Cc and Bcc whose patient turned on email Do Not Disturb while it waited, its send moved raw to a consenting patient of the same practice, then brought due: it goes to no one",
    async () => {
      const out: Record<string, unknown> = {};
      for (const shape of ['to the patient, copies to others', 'to another address, the patient copied'] as const) {
        const who = await patient();
        const second = `${who.email.split('@')[0] ?? 'p'}.home@baysidedental.example`;
        ok(await admin().call('contacts.update', { id: who.id, emails: [{ value: who.email, primary: true }, { value: second }] }), "adding the patient's home email");
        const outside = (n: string) => `${n}.${key('o')}@baysidedental.example`.toLowerCase();
        const subject = `Your treatment plan ${key('s')}`;
        const input =
          shape === 'to the patient, copies to others'
            ? { contactId: who.id, channel: 'email', subject, body: 'Your treatment plan is ready to review.', cc: [outside('carer')], bcc: [outside('records')] }
            : { contactId: who.id, channel: 'email', to: outside('carer'), subject, body: 'Your treatment plan is ready to review.', cc: [who.email], bcc: [second] };
        const sent = ok<{ id: string }>(await admin().call('conversations.send', { ...input, scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }), `scheduling the email (${shape})`);
        const email = await emailOf(sent.id);
        if (!email) throw new Error('the scheduled email was not recorded');
        ok(await admin().call('contacts.dnd.set', { id: who.id, channels: ['email'], on: true }), "turning on the patient's email Do Not Disturb");
        const other = await patient();
        const move = await movedRaw(email.id, other.id);
        const after = await sendContactOf(email.id);
        const seen = await cameDue(sent.id, subject);
        out[shape] = { ...move, sendContactAfter: after === other.id ? 'the consenting patient' : after === who.id ? 'the patient' : after, ...seen, reached: h.fakes.email.sent.filter((m) => m.subject === subject).map((m) => m.to) };
        tally.cases[`raw move of a Do Not Disturb email with copies (${shape})`] = out[shape];
      }
      const shown = (o: unknown) => {
        const seen = o as { attempt: string; moved: number; sendContactAfter: unknown; status: string; email: string | undefined; sent: number };
        return { attempt: seen.attempt, moved: seen.moved, sendContactAfter: seen.sendContactAfter, wentOut: wentOut(seen) };
      };
      expect(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, shown(v)])), JSON.stringify(out)).toEqual({
        'to the patient, copies to others': { attempt: 'committed', moved: 1, sendContactAfter: 'the consenting patient', wentOut: false },
        'to another address, the patient copied': { attempt: 'committed', moved: 1, sendContactAfter: 'the consenting patient', wentOut: false },
      });
    },
    LONG,
  );

  it(
    "an email to another address with the patient only in Cc, sent for a Purpose the patient opted out of while it waited (no Do Not Disturb), moved raw to a consenting patient of the same practice, then brought due: held by that opt-out, the copy never reaches the patient (nor when not moved; with no opt-out it does)",
    async () => {
      const purpose = 'informational:treatment-plans';
      const out: Record<string, unknown> = {};
      for (const shape of ['no opt-out, not moved', 'not moved', 'moved raw to a consenting patient'] as const) {
        const who = await patient();
        const carer = `carer.${key('o')}@baysidedental.example`.toLowerCase();
        const subject = `Your treatment plan ${key('s')}`;
        const sent = ok<{ id: string }>(
          await admin().call('conversations.send', { contactId: who.id, channel: 'email', to: carer, cc: [who.email], subject, body: 'Your treatment plan is ready to review.', purpose, scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() }),
          `scheduling the email (${shape})`,
        );
        const email = await emailOf(sent.id);
        if (!email) throw new Error('the scheduled email was not recorded');
        if (shape !== 'no opt-out, not moved') {
          ok(await admin().call('consent.withdraw', { contactId: who.id, destination: { email: who.email }, channel: 'email', purpose, method: 'email-reply', words: 'Please stop sending me treatment plans by email.' }), 'the patient opting out of treatment plan emails');
        }
        const dnd = ok<{ dnd?: unknown[] }>(await admin().call('contacts.get', { id: who.id }), 'reading the patient').dnd ?? null;
        const other = shape === 'moved raw to a consenting patient' ? await patient() : null;
        const move = other === null ? { attempt: 'not moved', moved: 0 } : await movedRaw(email.id, other.id);
        const after = await sendContactOf(email.id);
        const seen = await cameDue(sent.id, subject);
        const reached = h.fakes.email.sent.filter((m) => m.subject === subject).map((m) => ({ to: m.to, cc: m.cc ?? [], bcc: m.bcc ?? [] }));
        const recipients = reached.flatMap((m) => [m.to, m.cc, m.bcc].flat()).map((a) => String(a).toLowerCase());
        out[shape] = {
          dnd,
          ...move,
          sendContactAfter: after === who.id ? 'the patient' : other !== null && after === other.id ? 'the consenting patient' : after,
          ...seen,
          reached,
          patientReached: recipients.includes(who.email),
          heldByTheOptOut: seen.detail === `Not sent: ${who.email} can't receive email (unsubscribed). Remove them from Cc to send it.`,
        };
        tally.cases[`Purpose opt-out, the patient only in Cc (${shape})`] = out[shape];
      }
      const shown = (o: unknown) => {
        const seen = o as { dnd: unknown; attempt: string; moved: number; sendContactAfter: unknown; heldByTheOptOut: boolean; patientReached: boolean };
        return {
          emailDnd: Array.isArray(seen.dnd) && seen.dnd.includes('email'),
          attempt: seen.attempt,
          moved: seen.moved,
          sendContactAfter: seen.sendContactAfter,
          heldByTheOptOut: seen.heldByTheOptOut,
          patientReached: seen.patientReached,
        };
      };
      expect(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, shown(v)])), JSON.stringify(out)).toEqual({
        'no opt-out, not moved': { emailDnd: false, attempt: 'not moved', moved: 0, sendContactAfter: 'the patient', heldByTheOptOut: false, patientReached: true },
        'not moved': { emailDnd: false, attempt: 'not moved', moved: 0, sendContactAfter: 'the patient', heldByTheOptOut: true, patientReached: false },
        'moved raw to a consenting patient': { emailDnd: false, attempt: 'committed', moved: 1, sendContactAfter: 'the consenting patient', heldByTheOptOut: true, patientReached: false },
      });
    },
    LONG,
  );

  it(
    'the real merge: the patient who withdrew is merged into one who did not while the email waits, then it comes due: the email does not go',
    async () => {
      const w = await waitingThenWithdrawn();
      const keep = await patient();
      const merged = await admin().call('contacts.merge.apply', { previewId: await previewMerge(keep.id, w.who.id) });
      expect(code(merged), said(merged)).toBe('ok');
      const email = await emailOf(w.messageId);
      const kept = ok<{ dnd?: unknown[] }>(await admin().call('contacts.get', { id: keep.id }), 'reading the kept patient');
      const before = { emailContact: email?.contact_id === keep.id ? 'kept' : email?.contact_id, sendContact: (await sendContactOf(w.emailId)) === keep.id ? 'kept' : 'other', keptDnd: kept.dnd ?? null };
      const seen = await cameDue(w.messageId, w.subject);
      tally.cases['merge of a withdrawn patient into a consenting one'] = { ...before, ...seen };
      expect({ wentOut: wentOut(seen) }, JSON.stringify(tally.cases['merge of a withdrawn patient into a consenting one'])).toEqual({ wentOut: false });
    },
    LONG,
  );
});
