// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { newId } from '@mados/shared';
import type { Harness, Outcome } from '../src/index.ts';
import { OWNER, buy, carrierAccountOf, code, eventBody, fresh, hmac, ok, postEvent, rest, type Posted } from './attack-phone.ts';

export interface StartedCall {
  id: string;
  status: string;
  statusDetail: string | null;
  blockedReason: string | null;
  contactId: string | null;
}

export interface Carried {
  id: string;
  to: string;
  from: string;
  named: string | null;
  outcome: string;
  heard: string[];
  legs: { to: string; state: string }[];
  controls: { kind: string }[];
  detectMachine?: boolean;
}

export const relayed = (h: Harness): boolean => h.fakes.relay.relayed(h.fakes.carrierProvider.provider);

export const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let people = 0;
export async function person(h: Harness, subAccount = 'Acme', who = OWNER): Promise<{ id: string; phone: string }> {
  const phone = `+1312555${String(1000 + (people++ % 9000)).padStart(4, '0')}`;
  return { id: ok<{ id: string }>(await rest(h, who, subAccount).call('contacts.create', { firstName: 'Called', phone }), 'adding a Contact').id, phone };
}

export const placedSince = (h: Harness, mark: number): Carried[] => h.fakes.voice.calls.slice(mark).filter((c) => c.direction === 'outbound' && !c.drop);

export async function losingTheAnswer<T>(h: Harness, fn: () => Promise<T>): Promise<T> {
  const port = h.fakes.carrierProvider as unknown as { call: (...args: unknown[]) => Promise<unknown> };
  const real = port.call;
  const behindRelay = relayed(h);
  port.call = async (...args: unknown[]) => {
    port.call = real;
    if (behindRelay) {
      h.fakes.relay.loseNext(1);
      return real.apply(port, args);
    }
    await real.apply(port, args);
    throw new Error('carrier request timed out');
  };
  try {
    return await fn();
  } finally {
    port.call = real;
    if (behindRelay) h.fakes.relay.loseNext(0);
  }
}

export async function startLost(h: Harness, input: Record<string, unknown>, who = OWNER, subAccount = 'Acme', operationId?: string): Promise<{ call: StartedCall; carried: Carried }> {
  const mark = h.fakes.voice.calls.length;
  const outcome = await losingTheAnswer(h, () => rest(h, who, subAccount).call('calls.start', input, operationId === undefined ? {} : { operationId }));
  const call = ok<StartedCall>(outcome, 'starting a call whose carrier answer is lost');
  const carried = placedSince(h, mark)[0];
  if (!carried) throw new Error('the fake carrier placed no call, so no answer was lost');
  return { call, carried };
}

export async function start(h: Harness, input: Record<string, unknown>, who = OWNER, subAccount = 'Acme'): Promise<{ call: StartedCall; carried: Carried | null }> {
  const mark = h.fakes.voice.calls.length;
  const call = ok<StartedCall>(await rest(h, who, subAccount).call('calls.start', input), 'starting a call');
  return { call, carried: placedSince(h, mark)[0] ?? null };
}

export const unknownCarrierId = (): string => `CA${newId().replace(/-/g, '')}`;

export async function deliver(h: Harness, account: string, payload: string, signature: string): Promise<Posted> {
  const provider = h.fakes.carrierProvider.provider;
  if (!relayed(h)) return postEvent(h, account, payload, signature);
  const response = await h.fakes.relay.post(provider, 'phone.events.receive', { body: JSON.stringify({ provider, connection: account, payload, signature }), headers: { 'content-type': 'application/json' } });
  const body = await response.text();
  let parsed: { data?: Posted['data']; error?: Posted['error'] } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    parsed = {};
  }
  return { status: response.status, body, data: parsed.data ?? null, error: parsed.error ?? null };
}

export async function report(h: Harness, subAccount: string, data: Record<string, unknown>, options: { eventId?: string; secretOf?: string } = {}): Promise<Posted> {
  const carrier = await carrierAccountOf(h, subAccount);
  const secret = options.secretOf === undefined ? carrier.secret : (await carrierAccountOf(h, options.secretOf)).secret;
  const payload = eventBody('call', data, options.eventId);
  return deliver(h, carrier.account, payload, hmac(secret, payload));
}

export async function signedReport(h: Harness, subAccount: string, data: Record<string, unknown>): Promise<() => Promise<Posted>> {
  const carrier = await carrierAccountOf(h, subAccount);
  const payload = eventBody('call', data);
  const signature = hmac(carrier.secret, payload);
  return () => deliver(h, carrier.account, payload, signature);
}

export const answerOf = (posted: Posted): string => (posted.error ? `${posted.status} ${posted.error.code}` : String(posted.status));

export interface CallRow {
  id: string;
  subAccountId: string | null;
  version: string;
  data: Record<string, unknown>;
}

export async function callRow(h: Harness, id: string): Promise<CallRow> {
  const { rows } = await h.pools.admin.query<{ id: string; sub: string | null; version: string; data: Record<string, unknown> }>(
    "SELECT id::text, sub_account_id::text AS sub, version::text, data FROM phone.objects WHERE kind = 'call' AND id = $1",
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no call ${id} is kept`);
  return { id: row.id, subAccountId: row.sub, version: row.version, data: row.data };
}

export async function holders(h: Harness, carrierCallId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    "SELECT id::text FROM phone.objects WHERE kind = 'call' AND (data ->> 'carrierRef' = $1 OR data ->> 'contactRef' = $1) ORDER BY created_at, id",
    [carrierCallId],
  );
  return rows.map((r) => r.id);
}

export interface Usage {
  key: string;
  item: string;
  quantity: number;
  outcome: string;
  providerRef: string | null;
}

export async function usageOf(h: Harness, callId: string): Promise<Usage[]> {
  const { rows } = await h.pools.admin.query<{ op_id: string; item: string; quantity: string; outcome: string; provider_ref: string | null }>(
    'SELECT op_id, item, quantity::text, outcome, provider_ref FROM wallet.usage_event WHERE op_id LIKE $1 ORDER BY op_id',
    [`phone:call%:${callId}%`],
  );
  return rows.map((r) => ({ key: r.op_id.replace(callId, '<id>'), item: r.item, quantity: Number(r.quantity), outcome: r.outcome, providerRef: r.provider_ref }));
}

export async function usageSettled(h: Harness, callId: string, atLeast: number, ms = 20_000): Promise<Usage[]> {
  const until = Date.now() + ms;
  while ((await usageOf(h, callId)).length < atLeast && Date.now() < until) await sleep(100);
  await sleep(1_000);
  return usageOf(h, callId);
}

export async function holdOf(h: Harness, callId: string): Promise<string> {
  const id = (await callRow(h, callId)).data['reservationId'];
  if (typeof id !== 'string') return 'none';
  const { rows } = await h.pools.migrator.query<{ state: string }>('SELECT state FROM wallet.reservation WHERE id = $1', [id]);
  const state = rows[0]?.state;
  return state === undefined ? 'missing' : state === 'held' || state === 'unknown' ? 'open' : state;
}

export async function endings(h: Harness, callId: string): Promise<string[]> {
  return (await eventsOf(h, callId, ['calls.ended', 'calls.updated'])).map((e) => `${e.type} ${String(e.data['status'])} ${String(e.data['talkSeconds'])}`);
}

export async function eventsOf(h: Harness, callId: string, types: readonly string[]): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const { rows } = await h.pools.admin.query<{ event_type: string; data: Record<string, unknown> }>(
    "SELECT event_type, data FROM outbox_events WHERE kind = 'business' AND record_id = $1 AND event_type = ANY($2::text[]) ORDER BY seq",
    [callId, [...types]],
  );
  return rows.map((r) => ({ type: r.event_type, data: r.data }));
}

interface Entry {
  id: string;
  kind: string;
  call: { callId: string; direction: string; result: string; durationSeconds: number | null } | null;
}

export async function entriesOf(h: Harness, contactId: string, callId: string, who = OWNER, subAccount = 'Acme'): Promise<{ id: string; direction: string; result: string; durationSeconds: number | null }[]> {
  const d = rest(h, who, subAccount);
  const list = ok<{ conversations: { id: string }[] }>(await d.call('conversations.list', { filter: { contactId } }), "listing the Contact's conversations");
  const out = [];
  for (const conversation of list.conversations) {
    const page = ok<{ messages: Entry[] }>(await d.call('conversations.messages.list', { conversationId: conversation.id, limit: 200 }), 'reading the conversation');
    for (const m of page.messages) if (m.call?.callId === callId) out.push({ id: m.id, direction: m.call.direction, result: m.call.result, durationSeconds: m.call.durationSeconds });
  }
  return out;
}

export async function onTimeline(h: Harness, contactId: string, entryIds: readonly string[], who = OWNER, subAccount = 'Acme'): Promise<number> {
  const read = ok<{ entries: { type: string; refId: string | null }[] }>(await rest(h, who, subAccount).call('records.timeline.list', { recordId: contactId, types: ['call'], limit: 200 }), "reading the Contact's timeline");
  return read.entries.filter((e) => e.type === 'call' && e.refId !== null && entryIds.includes(e.refId)).length;
}

export function shape(row: CallRow): Record<string, unknown> {
  const d = row.data;
  return { status: d['status'], statusDetail: d['statusDetail'], carrierRef: d['carrierRef'], ended: d['endedAt'] !== null, durationSeconds: d['durationSeconds'] };
}

export async function lostAnswerThenReports(h: Harness): Promise<Record<string, unknown>> {
  const number = await buy(h, 'Acme');
  const who = await person(h);
  const { call, carried } = await startLost(h, { contactId: who.id, channelAccountId: number.id });
  const kept = await callRow(h, call.id);
  const waiting = { usage: await usageSettled(h, call.id, 0), hold: await holdOf(h, call.id), endings: await endings(h, call.id) };
  const names = { callId: call.id, carrierCallId: carried.id };
  const rang = await report(h, 'Acme', { ...names, event: 'ringing' });
  const ringing = await callRow(h, call.id);
  const answered = await h.fakes.voice.answer(carried.id);
  const talking = await callRow(h, call.id);
  await h.fakes.voice.talk(carried.id, 130);
  const completed = await h.fakes.voice.hangup(carried.id);
  const ended = await callRow(h, call.id);
  const entries = await entriesOf(h, who.id, call.id);
  const mine = (row: CallRow) => ({ ...shape(row), carrierRef: row.data['carrierRef'] === carried.id ? "the carrier's id" : row.data['carrierRef'] });
  return {
    asked: { carrierNamed: carried.named === call.id, to: carried.to === who.phone },
    answer: { status: call.status, notConfirmed: /did not confirm/.test(call.statusDetail ?? ''), carrierRef: kept.data['carrierRef'], ended: kept.data['endedAt'] !== null, waits: typeof kept.data['awaitsUntil'] === 'string' },
    waiting,
    reports: { ringing: rang.status, ringingOn: rang.data?.callId === call.id, answered: answered.status, completed: completed.status },
    ringing: mine(ringing),
    talking: mine(talking),
    ended: mine(ended),
    holders: (await holders(h, carried.id)).map((id) => (id === call.id ? 'the call' : id)),
    conversation: entries.map(({ direction, result, durationSeconds }) => ({ direction, result, durationSeconds })),
    onTimeline: await onTimeline(h, who.id, entries.map((e) => e.id)),
    usage: (await usageSettled(h, call.id, 1)).map((u) => ({ ...u, providerRef: u.providerRef === carried.id ? "the carrier's id" : u.providerRef })),
    hold: await holdOf(h, call.id),
    endings: await endings(h, call.id),
  };
}

export const WENT_ON = {
  asked: { carrierNamed: true, to: true },
  answer: { status: 'queued', notConfirmed: true, carrierRef: null, ended: false, waits: true },
  waiting: { usage: [], hold: 'open', endings: [] },
  reports: { ringing: 200, ringingOn: true, answered: 200, completed: 200 },
  ringing: { status: 'ringing', statusDetail: null, carrierRef: "the carrier's id", ended: false, durationSeconds: null },
  talking: { status: 'in-progress', statusDetail: null, carrierRef: "the carrier's id", ended: false, durationSeconds: null },
  ended: { status: 'completed', statusDetail: null, carrierRef: "the carrier's id", ended: true, durationSeconds: 130 },
  holders: ['the call'],
  conversation: [{ direction: 'outbound', result: 'answered', durationSeconds: 130 }],
  onTimeline: 1,
  usage: [
    { key: 'phone:call:<id>', item: 'voice.out', quantity: 3, outcome: 'settled', providerRef: "the carrier's id" },
    { key: 'phone:call:<id>:app', item: 'voice.app', quantity: 3, outcome: 'settled', providerRef: null },
  ],
  hold: 'settled',
  endings: ['calls.ended answered 130'],
};

export async function otherPlaceRefused(h: Harness, theirs: { subAccount: string; owner: string }, attacker = 'Acme'): Promise<Record<string, unknown>> {
  await buy(h, attacker);
  const number = await buy(h, theirs.subAccount, fresh(), theirs.owner);
  const who = await person(h, theirs.subAccount, theirs.owner);
  const { call, carried } = await startLost(h, { contactId: who.id, channelAccountId: number.id }, theirs.owner, theirs.subAccount);
  const names = { callId: call.id, carrierCallId: carried.id };
  const before = await callRow(h, call.id);
  const rang = await report(h, attacker, { ...names, event: 'ringing' });
  const ended = await report(h, attacker, { ...names, event: 'completed', durationSeconds: 60 });
  const forgedSignature = await report(h, theirs.subAccount, { ...names, event: 'ringing' }, { secretOf: attacker });
  const after = await callRow(h, call.id);
  const held = await holders(h, carried.id);
  const usage = await usageSettled(h, call.id, 0);
  const hold = await holdOf(h, call.id);
  const own = await report(h, theirs.subAccount, { ...names, event: 'ringing' });
  const taken = await callRow(h, call.id);
  await h.fakes.voice.hangup(carried.id);
  return {
    place: before.subAccountId === h.world.subAccount(theirs.subAccount).id,
    waiting: before.data['status'],
    refused: [answerOf(rang), answerOf(ended), forgedSignature.status],
    unchanged: isDeepStrictEqual(after, before) ? true : { before, after },
    held,
    usage: usage.map((u) => `${u.key} ${u.quantity} ${u.outcome}`),
    hold,
    own: own.status,
    taken: { status: taken.data['status'], underTheCarriersId: taken.data['carrierRef'] === carried.id },
  };
}

export const REFUSED_ELSEWHERE = {
  place: true,
  waiting: 'queued',
  refused: ['404 not_found', '404 not_found', 401],
  unchanged: true,
  held: [],
  usage: [],
  hold: 'open',
  own: 200,
  taken: { status: 'ringing', underTheCarriersId: true },
};

export async function hiddenElsewhere(h: Harness): Promise<Record<string, unknown>> {
  const number = await buy(h, 'Acme');
  await buy(h, 'Birch');
  await buy(h, 'Juniper', fresh(), 'Owner of Juniper');
  const who = await person(h);
  const { call, carried } = await startLost(h, { contactId: who.id, channelAccountId: number.id });
  const names = { callId: call.id, carrierCallId: carried.id };
  const before = await callRow(h, call.id);
  const from: Record<string, unknown> = {};
  for (const [staff, place] of [['Birch Admin', 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
    const d = rest(h, staff, place);
    from[place] = {
      listed: ok<{ calls: { id: string }[] }>(await d.call('calls.list', {}), `${staff} listing calls`).calls.some((c) => c.id === call.id),
      hangup: code(await d.call('calls.hangup', { id: call.id })),
      update: code(await d.call('calls.update', { id: call.id, notes: 'Seen from elsewhere' })),
      transfer: code(await d.call('calls.transfer', { id: call.id, to: { userId: h.world.user(staff).id } })),
      ringing: answerOf(await report(h, place, { ...names, event: 'ringing' })),
      completed: answerOf(await report(h, place, { ...names, event: 'completed', durationSeconds: 60 })),
    };
  }
  const after = await callRow(h, call.id);
  const held = await holders(h, carried.id);
  const usage = await usageSettled(h, call.id, 0);
  const hold = await holdOf(h, call.id);
  const own = await report(h, 'Acme', { ...names, event: 'ringing' });
  const taken = await callRow(h, call.id);
  await h.fakes.voice.hangup(carried.id);
  return {
    waiting: before.data['status'],
    from,
    unchanged: isDeepStrictEqual(after, before) ? true : { before, after },
    held,
    usage: usage.map((u) => `${u.key} ${u.quantity} ${u.outcome}`),
    hold,
    own: own.status,
    taken: { status: taken.data['status'], underTheCarriersId: taken.data['carrierRef'] === carried.id },
  };
}

const NOT_FOUND_THERE = { listed: false, hangup: 'not_found', update: 'not_found', transfer: 'not_found', ringing: '404 not_found', completed: '404 not_found' };

export const HIDDEN_ELSEWHERE = {
  waiting: 'queued',
  from: { Birch: NOT_FOUND_THERE, Juniper: NOT_FOUND_THERE },
  unchanged: true,
  held: [],
  usage: [],
  hold: 'open',
  own: 200,
  taken: { status: 'ringing', underTheCarriersId: true },
};
