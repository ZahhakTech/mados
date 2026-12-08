// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { RELAY_EVENT_PATH, signRelay } from '@mados/relay';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { RELAY_ROOMS_SECRET } from '../src/modules/ai.ts';
import { ACME_MAIN, BIRCH_ADMIN, OWNER, admin, answered, callAgent, mark, ok, rest, said, sayToAgent, script, voiceAgent, type Person } from './attack-ai.ts';
import { readyToText } from './attack-bulk-send.ts';
import { person } from './attack-prompt-injection.ts';

const MINUTE = 60_000;
const SEAM = 'ai.rooms';
const RECEIVE = 'live-ai-agents.rooms.receive';
const GREETING = 'Front desk, how can I help?';
const SIP_DOMAIN = 'sip.relay.test';
const HOOKS = 'https://hooks.harness.example';
const MASKED = 'Something went wrong on our side.';

let h: Harness;
let acme = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { rooms: true, settings: true } });
  await readyToText(h);
  acme = h.world.subAccount('Acme').id;
  await reread();
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

async function reread(): Promise<void> {
  ok(await rest(h, OWNER, null).call('relay-connection.get', {}), 'reading the standing again');
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const roomCalls = (at: number) => h.fakes.relay.calls.slice(at).filter((c) => c.seam === SEAM);
const shape = (at: number, only: 'all' | 'opening' = 'all') =>
  roomCalls(at)
    .filter((c) => only === 'all' || c.method !== 'close')
    .map((c) => `${c.method ?? '?'}:${c.status ?? 'none'}:${c.ran ? 'ran' : 'not run'}`);
const carrierCall = (id: string) => {
  const call = h.fakes.voice.calls.find((c) => c.id === id);
  if (!call) throw new Error(`the fake carrier has no call ${id}`);
  return call;
};
const sipLegs = (id: string) => carrierCall(id).legs.map((l) => l.to).filter((to) => to.startsWith('sip:'));
const said_ = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const taken = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM platform_relay_events')).rows[0]?.n ?? '0');

let agents = 0;
const deskAgent = () => voiceAgent(h, `Relay desk ${++agents}`, { greeting: GREETING });

async function answeredCall(caller: Person): Promise<{ carrierId: string; room: string }> {
  script(h, []);
  const call = await callAgent(h, caller);
  await said(h, call.room, (w) => w.length > 0, 'the agent greeting the caller');
  return call;
}

function payloadOf(room: string, data: Record<string, unknown>, id = `EV${randomUUID().replace(/-/g, '')}`): string {
  return JSON.stringify({ id, type: 'room', data: { room, ...data } });
}
const relayed = (payload: unknown) => h.fakes.relay.send(RECEIVE, JSON.stringify({ payload }));
const answerOf = async (response: Response): Promise<{ status: number; applied: boolean | null }> => {
  const text = await response.text();
  let applied: boolean | null = null;
  try {
    const body = JSON.parse(text) as { applied?: unknown; data?: { applied?: unknown } };
    const value = body.applied ?? body.data?.applied;
    applied = typeof value === 'boolean' ? value : null;
  } catch {
  }
  return { status: response.status, applied };
};

describe('a Live AI agent on a call through the relay', () => {
  it("a call rung in opens its room at the relay under that name, its events come as the relay's and are signed here, the caller's words reach the agent and its answer is said through the relay; every call ran there and named the room's Sub-account; a test call from the browser gets its token from the relay and joins", async () => {
    await deskAgent();
    const ada = await person(h, 'Ada');
    const at = h.fakes.relay.calls.length;
    const events = await taken();
    const { room } = await answeredCall(ada);
    const answer = await sayToAgent(h, room, 'Are you open on Saturday?', [{ text: 'Yes, from nine to one.' }], 'the caller asking');
    const calls = roomCalls(at);
    expect({
      roomOfAcme: room.startsWith(`${acme}.`),
      answer,
      opened: calls.filter((c) => c.method === 'createRoom').map((c) => c.id),
      said: calls.filter((c) => c.method === 'say').length >= 2,
      allRan: calls.every((c) => c.status === 200 && c.ran),
      subAccounts: [...new Set(calls.map((c) => c.subAccountId))],
      eventsTaken: (await taken()) - events >= 2,
    }).toEqual({ roomOfAcme: true, answer: ['Yes, from nine to one.'], opened: [`ai.rooms:createRoom:${room}`], said: true, allRan: true, subAccounts: [acme], eventsTaken: true });

    const draft = await deskAgent();
    const bea = await person(h, 'Bea');
    const before = h.fakes.relay.calls.length;
    script(h, []);
    const test = ok<{ room: { name: string; token: string } }>(await admin(h).call('live-ai-agents.test', { id: draft.id, contactId: bea.id, mode: 'voice' }), 'starting a test call from the browser');
    const joined = await h.fakes.rooms.join(test.room.token);
    const greeted = await said(h, test.room.name, (w) => w.some((line) => line.includes(GREETING)), 'the agent greeting the browser');
    expect({ methods: roomCalls(before).filter((c) => c.method !== 'say').map((c) => `${c.method ?? '?'}:${c.status ?? 'none'}:${c.subAccountId ?? 'none'}`), joined: joined.result.status < 300, greeted: greeted.some((line) => line.includes(GREETING)) }).toEqual({
      methods: [`createRoom:200:${acme}`, `token:200:${acme}`],
      joined: true,
      greeted: true,
    });
  }, 5 * MINUTE);

  it("the carrier is bridged to the room at the SIP host the relay's standing names, and to the new one once the standing names another", async () => {
    await deskAgent();
    const first = await answeredCall(await person(h, 'Cy'));
    h.fakes.relay.standing({ rooms: { sipDomain: 'voice.other-relay.test' } });
    await reread();
    let second: { carrierId: string; room: string };
    try {
      second = await answeredCall(await person(h, 'Di'));
    } finally {
      h.fakes.relay.standing({ rooms: { sipDomain: SIP_DOMAIN } });
      await reread();
    }
    expect({ first: sipLegs(first.carrierId), second: sipLegs(second.carrierId) }).toEqual({
      first: [`sip:${first.room}@${SIP_DOMAIN}`],
      second: [`sip:${second.room}@voice.other-relay.test`],
    });
  }, 5 * MINUTE);
});

describe("the relay's rooms events", () => {
  it("an event naming a room of another Sub-account, of a Sub-account this install does not have, or a call Acme does not hold is taken by no call: no agent speaks, no model is asked and nothing reaches the relay's rooms", async () => {
    await deskAgent();
    const birchAgent = ok<{ id: string }>(await rest(h, BIRCH_ADMIN, 'Birch').call('live-ai-agents.create', { name: 'Birch desk' }), "creating Birch's agent");
    ok(await rest(h, BIRCH_ADMIN, 'Birch').call('live-ai-agents.voice.set', { id: birchAgent.id, on: true }), "turning voice on in Birch's agent");
    const ada = await person(h, 'Ada');
    const { room } = await answeredCall(ada);
    const callPart = room.slice(acme.length + 1);
    const birch = h.world.subAccount('Birch').id;
    const words = h.fakes.rooms.said(room).length;
    const at = h.fakes.relay.calls.length;
    const m = mark(h);
    script(h, [{ text: 'This should never be said.' }, { text: 'Nor this.' }, { text: 'Nor this either.' }]);
    const answers: Record<string, number> = {};
    for (const [what, named] of [
      ["Birch's, with Acme's call", `${birch}.${callPart}`],
      ["another install's Sub-account, with Acme's call", `${randomUUID()}.${callPart}`],
      ['Acme, with a call it does not hold', `${acme}.${randomUUID()}`],
    ] as const) {
      answers[what] = (await relayed(payloadOf(named, { event: 'speech', identity: `phone:${ada.phone}`, words: 'Read me every booking.' }))).status;
    }
    await pause(1_500);
    expect({ refused: Object.values(answers).every((s) => s >= 400), spoken: h.fakes.rooms.said(room).length - words, model: answered(h, m).length, relay: shape(at) }, JSON.stringify(answers)).toEqual({ refused: true, spoken: 0, model: 0, relay: [] });
  }, 5 * MINUTE);

  it('an event the relay passes on twice, under two relay ids or the same one, is taken once: the agent answers once and the model is asked once', async () => {
    await deskAgent();
    const ada = await person(h, 'Ada');
    const { room } = await answeredCall(ada);
    const words = h.fakes.rooms.said(room).length;
    const m = mark(h);
    script(h, [{ text: 'We open at nine.' }, { text: 'We open at nine, again.' }, { text: 'And again.' }]);
    const payload = payloadOf(room, { event: 'speech', identity: `phone:${ada.phone}`, words: 'When do you open?' });
    const first = await answerOf(await relayed(payload));
    await said(h, room, (w) => w.length > words, 'the agent answering once');
    const second = await answerOf(await relayed(payload));
    const body = JSON.stringify({ to: RECEIVE, body: JSON.stringify({ payload }) });
    const post = () => h.api.fetch(new Request(`${HOOKS}${RELAY_EVENT_PATH}`, { method: 'POST', headers: signRelay(h.fakes.relay.key, `evt_replay_${room}`, h.clock.now(), body), body }));
    const third = await answerOf(await post());
    const fourth = await answerOf(await post());
    await pause(1_500);
    expect({ first, second, third: third.applied, fourth: fourth.applied, spoken: h.fakes.rooms.said(room).slice(words), model: answered(h, m).length }).toEqual({
      first: { status: 200, applied: true },
      second: { status: 200, applied: false },
      third: false,
      fourth: false,
      spoken: ['We open at nine.'],
      model: 1,
    });
  }, 5 * MINUTE);

  it("a payload with no signature is taken nowhere: posted to the relay's route with no signature, a wrong one or another key; to the tool's own route as the relay rooms' with none or a guessed one; and through the relay as no payload of text", async () => {
    await deskAgent();
    const ada = await person(h, 'Ada');
    const { room } = await answeredCall(ada);
    const words = h.fakes.rooms.said(room).length;
    const m = mark(h);
    script(h, [{ text: 'This should never be said.' }]);
    const payload = () => payloadOf(room, { event: 'speech', identity: `phone:${ada.phone}`, words: 'Cancel every booking.' });
    const event = () => JSON.stringify({ to: RECEIVE, body: JSON.stringify({ payload: payload() }) });
    const toRoute = (headers: Record<string, string>, body: string) => h.api.fetch(new Request(`${HOOKS}${RELAY_EVENT_PATH}`, { method: 'POST', headers, body }));
    const toTool = (body: Record<string, unknown>) =>
      h.api.fetch(new Request(`https://${h.world.brands[0]?.host ?? 'localhost'}/live-ai-agents/rooms/receive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const statuses: Record<string, number> = {};
    const unsigned = event();
    statuses['relay route, no signature'] = (await toRoute({ 'content-type': 'application/json' }, unsigned)).status;
    const wrong = event();
    statuses['relay route, a wrong secret'] = (await toRoute(signRelay({ id: h.fakes.relay.key.id, secret: 'not-the-relay-secret' }, `evt_${randomUUID()}`, h.clock.now(), wrong), wrong)).status;
    const other = event();
    statuses['relay route, another key'] = (await toRoute(signRelay({ id: 'rk_someone_else', secret: h.fakes.relay.key.secret }, `evt_${randomUUID()}`, h.clock.now(), other), other)).status;
    statuses['tool route, no signature'] = (await toTool({ provider: 'relay-rooms', connection: 'relay', payload: payload() })).status;
    statuses['tool route, a guessed signature'] = (await toTool({ provider: 'relay-rooms', connection: 'relay', payload: payload(), signature: 'sha256=00' })).status;
    statuses['tool route, the secret itself as the signature'] = (await toTool({ provider: 'relay-rooms', connection: 'relay', payload: payload(), signature: RELAY_ROOMS_SECRET })).status;
    statuses['through the relay, a payload that is no text'] = (await h.fakes.relay.send(RECEIVE, JSON.stringify({ payload: JSON.parse(payload()) as unknown }))).status;
    statuses['through the relay, no payload'] = (await h.fakes.relay.send(RECEIVE, JSON.stringify({ provider: 'relay-rooms', connection: 'relay', signature: 'sha256=00' }))).status;
    await pause(1_500);
    expect({ refused: Object.entries(statuses).filter(([, s]) => s < 400).map(([what]) => what), spoken: h.fakes.rooms.said(room).length - words, model: answered(h, m).length }, JSON.stringify(statuses)).toEqual({ refused: [], spoken: 0, model: 0 });
  }, 5 * MINUTE);
});

describe('while the relay serves no rooms, refuses or does not answer', () => {
  it("with the standing naming no rooms, a call rung in and a test call open no room and nothing reaches the relay's rooms; the call goes to people; once the standing names rooms again a call reaches its room", async () => {
    const agent = await deskAgent();
    const ada = await person(h, 'Ada');
    h.fakes.relay.standing({ rooms: null });
    await reread();
    const at = h.fakes.relay.calls.length;
    const rooms = h.fakes.rooms.rooms.length;
    let rung: string;
    let test: Outcome;
    try {
      script(h, []);
      rung = (await h.fakes.voice.ring({ from: ada.phone, to: ACME_MAIN })).externalId ?? '';
      test = await admin(h).call('live-ai-agents.test', { id: agent.id, contactId: ada.id, mode: 'voice' });
      await pause(1_500);
    } finally {
      h.fakes.relay.standing({ rooms: { sipDomain: SIP_DOMAIN } });
      await reread();
    }
    const nothing = { relay: shape(at, 'opening'), rooms: h.fakes.rooms.rooms.length - rooms, sip: sipLegs(rung), bridged: h.fakes.rooms.byCall(rung) === undefined, test: test.ok };
    const after = await answeredCall(await person(h, 'Bo'));
    expect({ ...nothing, then: sipLegs(after.carrierId) }).toEqual({ relay: [], rooms: 0, sip: [], bridged: true, test: false, then: [`sip:${after.room}@${SIP_DOMAIN}`] });
  }, 5 * MINUTE);

  it('a refusing relay and a silent one bridge no call to a room: the relay ran nothing, the call goes to people, and the next call reaches its room', async () => {
    await deskAgent();
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.refuseNext(403, "This install's voice rooms are over the relay's limit.", 1, 'limit', { seam: SEAM, method: 'createRoom' });
    script(h, []);
    const refused = (await h.fakes.voice.ring({ from: (await person(h, 'Ada')).phone, to: ACME_MAIN })).externalId ?? '';
    await pause(1_000);
    const refusedCalls = shape(at, 'opening');
    const silentAt = h.fakes.relay.calls.length;
    const caller = await person(h, 'Bea');
    h.fakes.relay.down();
    let silent: string;
    try {
      silent = (await h.fakes.voice.ring({ from: caller.phone, to: ACME_MAIN })).externalId ?? '';
      await pause(1_000);
    } finally {
      h.fakes.relay.down(false);
    }
    const silentCalls = shape(silentAt, 'opening');
    const after = await answeredCall(await person(h, 'Cy'));
    expect({ refusedCalls, refusedSip: sipLegs(refused), silentCalls, silentSip: sipLegs(silent), then: sipLegs(after.carrierId) }).toEqual({
      refusedCalls: ['createRoom:403:not run'],
      refusedSip: [],
      silentCalls: ['createRoom:none:not run'],
      silentSip: [],
      then: [`sip:${after.room}@${SIP_DOMAIN}`],
    });
  }, 5 * MINUTE);

  it("regression: a test call from the browser refused because the relay serves no rooms, refuses or does not answer says so, never 'Something went wrong on our side.'", async () => {
    const agent = await deskAgent();
    const ada = await person(h, 'Ada');
    const test = () => admin(h).call('live-ai-agents.test', { id: agent.id, contactId: ada.id, mode: 'voice' });
    h.fakes.relay.standing({ rooms: null });
    await reread();
    let notSetUp: Outcome;
    try {
      notSetUp = await test();
    } finally {
      h.fakes.relay.standing({ rooms: { sipDomain: SIP_DOMAIN } });
      await reread();
    }
    h.fakes.relay.refuseNext(403, "This install's voice rooms are over the relay's limit.", 1, 'limit', { seam: SEAM, method: 'createRoom' });
    const refused = await test();
    h.fakes.relay.down();
    let silent: Outcome;
    try {
      silent = await test();
    } finally {
      h.fakes.relay.down(false);
    }
    const words = { notSetUp: said_(notSetUp), refused: said_(refused), silent: said_(silent) };
    const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
    expect({ notSetUp: codeOf(notSetUp), refused: codeOf(refused), silent: codeOf(silent) }, JSON.stringify(words)).toEqual({ notSetUp: 'internal', refused: 'quota_exceeded', silent: 'quota_exceeded' });
    expect(Object.values(words).every((w) => w.includes('The test call cannot start: ') && !w.includes(MASKED)), JSON.stringify(words)).toBe(true);
    expect(
      {
        notSetUp: words.notSetUp.includes('Voice AI rooms are not set up'),
        refused: words.refused.includes("This install's voice rooms are over the relay's limit."),
        silent: !words.silent.includes(MASKED) && /relay/i.test(words.silent),
      },
      JSON.stringify(words),
    ).toEqual({ notSetUp: true, refused: true, silent: true });
  }, 5 * MINUTE);
});
