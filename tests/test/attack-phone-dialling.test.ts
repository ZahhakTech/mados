// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { createStore, createTwilio, twilioSignature, VOICE_PATH, type HttpAnswer, type HttpRequest, type Store, type Twilio } from '@mados/twilio';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { OWNER, bootPhone, buy, carrierAccountOf, hmac, ok, postEvent, rest, type Bought } from './attack-phone.ts';
import { callRow, placedSince, said } from './attack-phone-lost-answer.ts';

const HOOK = 'https://hooks.dialling.test';
const sid = (prefix: string) => `${prefix}${randomBytes(16).toString('hex')}`;
const PARENT = sid('AC');
const PARENT_TOKEN = randomBytes(16).toString('hex');

const countryOf = (number: string): string | null =>
  number.startsWith('+1') ? 'US' : number.startsWith('+44') ? 'GB' : number.startsWith('+33') ? 'FR' : number.startsWith('+995') ? 'GE' : number.startsWith('+49') ? 'DE' : null;
const LISTED = ['CA', 'DE', 'FR', 'GB', 'GE', 'US'];

interface TwAccount {
  sid: string;
  token: string;
  parent: string | null;
  name: string;
  inherit: boolean;
  countries: Set<string>;
}

interface TwCall {
  sid: string;
  account: string;
  from: string;
  to: string;
  parent: string | null;
  status: 'ringing' | 'in-progress' | 'completed' | 'failed';
  dial: { action: string; records: boolean; callback: string | null; events: string[]; child: string } | null;
  recordings: { sid: string; status: 'in-progress' | 'completed' | 'stopped' }[];
}

interface TwParticipant {
  callSid: string;
  label: string;
  muted: boolean;
  hold: boolean;
}

interface TwConference {
  sid: string;
  name: string;
  account: string;
  participants: TwParticipant[];
  recording: boolean;
}

const unescape = (value: string) => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attrOf = (attrs: string, name: string): string | null => {
  const m = new RegExp(`${name}="([^"]*)"`).exec(attrs);
  return m?.[1] === undefined ? null : unescape(m[1]);
};

class FakeTwilio {
  readonly accounts = new Map<string, TwAccount>();
  readonly calls = new Map<string, TwCall>();
  readonly conferences = new Map<string, TwConference>();
  readonly asks: { method: string; host: string; path: string; form: Record<string, string>; as: string; password: string }[] = [];
  readonly neverJoins = new Set<string>();
  readonly actionsLost = new Set<string>();
  front: ((url: string, params: Record<string, string>, token: string) => Promise<string>) | null = null;
  readonly errors: string[] = [];
  private due: (() => Promise<void>)[] = [];
  private pending: Promise<void> = Promise.resolve();

  constructor() {
    this.accounts.set(PARENT, { sid: PARENT, token: PARENT_TOKEN, parent: null, name: 'our parent', inherit: false, countries: new Set(['US', 'CA', 'GB']) });
  }

  account(name: string, parent = PARENT): TwAccount {
    const made: TwAccount = { sid: sid('AC'), token: randomBytes(16).toString('hex'), parent, name, inherit: false, countries: new Set(['US', 'CA']) };
    this.accounts.set(made.sid, made);
    return made;
  }

  allows(account: string, country: string): boolean {
    const a = this.accounts.get(account);
    if (!a) return false;
    const parent = a.parent === null ? null : this.accounts.get(a.parent);
    return (a.inherit && parent ? parent.countries : a.countries).has(country);
  }

  place(input: { sid: string; account: string; from: string; softphone: string; to: string; dial: string }): void {
    const child = sid('CA');
    const attrs = /<Dial([^>]*)>/.exec(input.dial)?.[1] ?? '';
    const action = attrOf(attrs, 'action');
    if (action === null) throw new Error(`the softphone's Dial has no action: ${input.dial}`);
    const dial = { action, records: attrOf(attrs, 'record') !== null, callback: attrOf(attrs, 'recordingStatusCallback'), events: (attrOf(attrs, 'recordingStatusCallbackEvent') ?? 'completed').split(' '), child };
    this.calls.set(input.sid, { sid: input.sid, account: input.account, from: input.from, to: input.softphone, parent: null, status: 'in-progress', dial, recordings: [] });
    this.calls.set(child, { sid: child, account: input.account, from: input.from, to: input.to, parent: input.sid, status: 'ringing', dial: null, recordings: [] });
  }

  async answer(parentSid: string): Promise<void> {
    const parent = this.calls.get(parentSid);
    const dial = parent?.dial;
    const child = dial ? this.calls.get(dial.child) : undefined;
    if (!parent || !dial || !child) throw new Error(`the fake Twilio has no Dial on ${parentSid}`);
    child.status = 'in-progress';
    if (!dial.records) return;
    const recording = { sid: sid('RE'), status: 'in-progress' as const };
    parent.recordings.push(recording);
    if (dial.callback === null || !dial.events.includes('in-progress') || !this.front) return;
    const token = this.accounts.get(parent.account)?.token ?? '';
    await this.front(dial.callback, { AccountSid: parent.account, CallSid: parent.sid, RecordingSid: recording.sid, RecordingStatus: 'in-progress' }, token);
  }

  recorded(parentSid: string): boolean {
    const conference = this.conferences.get(`call-${parentSid}`);
    const sids = [parentSid, ...(conference?.participants.map((p) => p.callSid) ?? [])];
    return (conference?.recording ?? false) || sids.some((s) => this.calls.get(s)?.recordings.some((r) => r.status === 'in-progress') ?? false);
  }

  async dialEnded(parent: TwCall, child: string, status: string, extra: Record<string, string> = {}): Promise<void> {
    const action = parent.dial?.action;
    if (action === undefined || !this.front) return;
    parent.dial = null;
    const token = this.accounts.get(parent.account)?.token ?? '';
    const params = { CallSid: parent.sid, AccountSid: parent.account, From: parent.from, To: parent.to, CallStatus: 'in-progress', Direction: 'outbound-api', ApiVersion: '2010-04-01', DialCallSid: child, DialCallStatus: status, ...extra };
    this.follow(parent, await this.front(action, params, token));
  }

  private json(status: number, body: unknown): HttpAnswer {
    return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) };
  }

  private notAuthorized(to: string): HttpAnswer {
    return this.json(400, { code: 21215, message: `Account not authorized to call ${to}. Perhaps you need to enable some international permissions: https://www.twilio.com/console/voice/calls/geo-permissions/low-risk`, status: 400 });
  }

  private leaveDial(call: TwCall): void {
    const parent = call.parent === null ? undefined : this.calls.get(call.parent);
    if (!parent?.dial || parent.dial.child !== call.sid) return;
    for (const r of parent.recordings) if (r.status === 'in-progress') r.status = 'completed';
    if (this.actionsLost.has(parent.sid)) {
      parent.dial = null;
      return;
    }
    this.due.push(() => this.dialEnded(parent, call.sid, 'completed', { DialCallDuration: '3', DialBridged: 'true' }));
  }

  private join(call: TwCall, name: string, label: string, records: boolean): void {
    if (this.neverJoins.has(name)) return;
    let conference = this.conferences.get(name);
    if (!conference) {
      conference = { sid: sid('CF'), name, account: call.account, participants: [], recording: false };
      this.conferences.set(name, conference);
    }
    if (records) conference.recording = true;
    conference.participants = conference.participants.filter((p) => p.callSid !== call.sid);
    conference.participants.push({ callSid: call.sid, label, muted: false, hold: false });
  }

  follow(call: TwCall, twiml: string): void {
    const conference = /<Conference([^>]*)>([^<]*)<\/Conference>/.exec(twiml);
    if (conference) {
      this.leaveDial(call);
      const attrs = conference[1] ?? '';
      this.join(call, unescape(conference[2] ?? ''), attrOf(attrs, 'participantLabel') ?? '', /record="record-from/.test(attrs));
    }
    if (/<Hangup\/>/.test(twiml)) call.status = 'completed';
  }

  private conferenceAt(account: string, key: string): TwConference | undefined {
    return [...this.conferences.values()].find((c) => c.account === account && (c.sid === key || c.name === key));
  }

  readonly transport = async (request: HttpRequest): Promise<HttpAnswer> => {
    const url = new URL(request.url);
    const basic = Buffer.from((request.headers['authorization'] ?? '').replace(/^Basic /, ''), 'base64').toString('utf8');
    const as = basic.split(':')[0] ?? '';
    const password = basic.slice(as.length + 1);
    const form = Object.fromEntries(new URLSearchParams(request.body?.toString('utf8') ?? ''));
    const query = Object.fromEntries(url.searchParams);
    this.asks.push({ method: request.method, host: url.hostname, path: url.pathname, form, as, password });
    const path = url.pathname;
    if (url.hostname === 'voice.twilio.com') {
      const account = this.accounts.get(as);
      if (account === undefined || account.token !== password) return this.json(401, { code: 20003, message: 'Authenticate', status: 401 });
      if (path === '/v1/Settings' && request.method === 'POST') {
        account.inherit = form['DialingPermissionsInheritance'] === 'true';
        return this.json(200, { dialing_permissions_inheritance: account.inherit });
      }
      if (path === '/v1/DialingPermissions/Countries' && request.method === 'GET') {
        return this.json(200, { content: LISTED.map((iso) => ({ iso_code: iso, low_risk_numbers_enabled: this.allows(account.sid, iso) })), meta: { next_page_url: null } });
      }
      if (path === '/v1/DialingPermissions/BulkCountryUpdates' && request.method === 'POST') {
        const updates = JSON.parse(form['UpdateRequest'] ?? '[]') as { iso_code: string; low_risk_numbers_enabled: string }[];
        for (const u of updates) {
          if (u.low_risk_numbers_enabled === 'true') account.countries.add(u.iso_code);
          else account.countries.delete(u.iso_code);
        }
        return this.json(202, { update_count: updates.length, update_request: form['UpdateRequest'] ?? '' });
      }
      const country = /^\/v1\/DialingPermissions\/Countries\/([A-Z]{2})$/.exec(path)?.[1];
      if (country !== undefined) return this.json(200, { iso_code: country, low_risk_numbers_enabled: this.allows(account.sid, country) });
      return this.json(404, { code: 20404, message: 'not found', status: 404 });
    }
    if (path === '/2010-04-01/Accounts.json') {
      if (request.method === 'POST') {
        const made = this.account(form['FriendlyName'] ?? '', as);
        return this.json(201, { sid: made.sid, auth_token: made.token, friendly_name: made.name, status: 'active' });
      }
      const listed = [...this.accounts.values()].filter((a) => a.parent === as && (query['FriendlyName'] === undefined || a.name === query['FriendlyName']));
      return this.json(200, { accounts: listed.map((a) => ({ sid: a.sid, auth_token: a.token, friendly_name: a.name, status: 'active' })), next_page_uri: null });
    }
    const m = /^\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})\/(.+)$/.exec(path);
    const account = m?.[1] ?? '';
    const tail = m?.[2] ?? '';
    if (tail === 'Keys.json') return this.json(201, { sid: sid('SK'), secret: randomBytes(16).toString('hex') });
    if (tail === 'IncomingPhoneNumbers.json' && request.method === 'GET') return this.json(200, { incoming_phone_numbers: [], next_page_uri: null });
    if (tail === 'Calls.json' && request.method === 'POST') {
      const to = form['To'] ?? '';
      const country = countryOf(to);
      if (!to.startsWith('client:') && (country === null || !this.allows(account, country))) return this.notAuthorized(to);
      const made: TwCall = { sid: sid('CA'), account, from: form['From'] ?? '', to, parent: null, status: 'ringing', dial: null, recordings: [] };
      this.calls.set(made.sid, made);
      return this.json(201, { sid: made.sid });
    }
    if (tail === 'Calls.json') {
      const children = [...this.calls.values()].filter((c) => c.parent === query['ParentCallSid'] && (query['Status'] === undefined || c.status === query['Status']));
      return this.json(200, { calls: children.map((c) => ({ sid: c.sid, to: c.to, status: c.status })) });
    }
    const callPath = /^Calls\/(CA[0-9a-f]{32})(\.json|\/Recordings\.json|\/Recordings\/(RE[0-9a-f]{32})\.json)$/.exec(tail);
    if (callPath) {
      const call = this.calls.get(callPath[1] ?? '');
      if (!call) return this.json(404, { code: 20404, message: 'The requested resource was not found', status: 404 });
      if (callPath[2] === '.json') {
        if (form['Status'] === 'completed') call.status = 'completed';
        if (form['Twiml'] !== undefined) this.follow(call, form['Twiml']);
        return this.json(200, { sid: call.sid });
      }
      if (callPath[3] !== undefined) {
        const recording = call.recordings.find((r) => r.sid === callPath[3]);
        if (recording && form['Status'] === 'stopped') recording.status = 'stopped';
        return this.json(200, { sid: callPath[3] });
      }
      if (request.method === 'POST') {
        const made = { sid: sid('RE'), status: 'in-progress' as const };
        call.recordings.push(made);
        return this.json(201, made);
      }
      return this.json(200, { recordings: call.recordings.map((r) => ({ sid: r.sid, status: r.status })) });
    }
    if (tail === 'Conferences.json') {
      await this.pending;
      const live = [...this.conferences.values()].filter((c) => c.account === account && c.participants.length > 0 && (query['FriendlyName'] === undefined || c.name === query['FriendlyName']));
      return this.json(200, { conferences: live.map((c) => ({ sid: c.sid, friendly_name: c.name, status: 'in-progress' })) });
    }
    const conferencePath = /^Conferences\/([^/]+?)(\.json|\/Participants\.json|\/Participants\/([^/]+)\.json)$/.exec(tail);
    if (conferencePath) {
      const key = decodeURIComponent(conferencePath[1] ?? '');
      if (conferencePath[2] === '.json') return this.json(200, { sid: key });
      if (conferencePath[2] === '/Participants.json' && request.method === 'POST') {
        const to = form['To'] ?? '';
        const country = countryOf(to);
        if (!to.startsWith('client:') && (country === null || !this.allows(account, country))) return this.notAuthorized(to);
        const made: TwCall = { sid: sid('CA'), account, from: form['From'] ?? '', to, parent: null, status: 'ringing', dial: null, recordings: [] };
        this.calls.set(made.sid, made);
        this.join(made, key, form['Label'] ?? '', form['ConferenceRecord'] !== undefined);
        return this.json(201, { call_sid: made.sid, label: form['Label'] ?? null });
      }
      await this.pending;
      const conference = this.conferenceAt(account, key);
      if (conferencePath[2] === '/Participants.json') {
        const answer = this.json(200, { participants: (conference?.participants ?? []).map((p) => ({ call_sid: p.callSid, label: p.label, muted: p.muted, hold: p.hold })) });
        const due = this.due;
        this.due = [];
        this.pending = Promise.all(due.map((f) => f().catch((error: unknown) => void this.errors.push(String(error))))).then(() => undefined);
        return answer;
      }
      const target = decodeURIComponent(conferencePath[3] ?? '');
      const participant = conference?.participants.find((p) => p.callSid === target || p.label === target);
      if (!conference || !participant) return this.json(404, { code: 20404, message: 'The requested resource was not found', status: 404 });
      if (request.method === 'DELETE') {
        conference.participants = conference.participants.filter((p) => p !== participant);
        return { status: 204, headers: {}, body: Buffer.alloc(0) };
      }
      if (form['Muted'] !== undefined) participant.muted = form['Muted'] === 'true';
      if (form['Hold'] !== undefined) participant.hold = form['Hold'] === 'true';
      return this.json(200, { call_sid: participant.callSid, muted: participant.muted, hold: participant.hold });
    }
    this.errors.push(`asked ${request.method} ${request.url}, which the fake Twilio does not know`);
    return this.json(404, { code: 20404, message: 'The requested resource was not found', status: 404 });
  };
}

let h: Harness;
let wire: FakeTwilio;
let twilio: Twilio;
let store: Store;
let acme: TwAccount;
let plain: Bought;
let recorded: Bought;
const reported: string[] = [];

type Control = Parameters<Twilio['carrier']['control']>[1];

async function importCallsAbroad(): Promise<void> {
  const route = (item: string, cost: bigint, dest: string[], country: string) => ({
    item,
    cost,
    margin: 'usage' as const,
    unit: 'minute',
    currency: 'USD',
    label: item,
    scope: `voice:${country}`,
    route: { service: 'voice.out', destinationPrefixes: dest, originationPrefixes: ['ALL'] },
    parts: [{ amount: cost, what: "Twilio's list price", source: `https://pricing.twilio.com/v2/Voice/Countries/${country}`, at: new Date(h.clock.now()).toISOString() }],
  });
  const read = { provider: 'carrier', readAt: new Date(h.clock.now()), rates: [route('voice.out.gb', 15_800n, ['44'], 'GB'), route('voice.out.gb.mobile', 30_500n, ['447'], 'GB'), route('voice.out.fr', 30_000n, ['33'], 'FR')], complete: ['voice:GB', 'voice:FR'], unpriced: [], failed: [] };
  const published = await new Wallet(h.pools.migrator, defaultConfig(() => h.clock.now())).publishSupplierRates(read, { marginBps: { usage: 3_000, fees: 0 }, freshForMs: 3_650 * 86_400_000, everyMs: 6 * 3_600_000 });
  if (published.outcome === 'refused') throw new Error(`the import refused the routes: ${published.why ?? ''}`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await h.engine?.settle();
}

beforeAll(async () => {
  h = await bootPhone();
  await importCallsAbroad();
  plain = await buy(h, 'Acme');
  recorded = await buy(h, 'Acme');
  ok(await rest(h).call('phone-numbers.update', { id: recorded.id, recording: { record: true, transcribe: false } }), 'recording the second number');
  const acmeCarrier = await carrierAccountOf(h, 'Acme');
  wire = new FakeTwilio();
  twilio = createTwilio({
    settings: { accountSid: PARENT, username: PARENT, password: PARENT_TOKEN, isvProfile: null, light: null, noticesEmail: null },
    system: h.pools.migrator,
    hookBase: HOOK,
    numbersKey: Buffer.alloc(32, 7),
    monthlyPrice: () => 1_000_000,
    findConnection: (_provider, ref) => {
      const token = wire.accounts.get(ref)?.token;
      return Promise.resolve(token === undefined ? null : { id: `connection-${ref}`, accountId: h.world.account('Harbor').id, subAccountId: null, secrets: [token] });
    },
    deliver: async (_path, body) => {
      const { payload } = JSON.parse(body) as { payload: string };
      reported.push(payload);
      const posted = await postEvent(h, acmeCarrier.account, payload, hmac(acmeCarrier.secret, payload));
      return new Response(posted.body, { status: posted.status, headers: { 'content-type': 'application/json' } });
    },
    onError: (error) => wire.errors.push(error instanceof Error ? error.message : String(error)),
    transport: wire.transport,
  });
  store = createStore(h.pools.migrator);
  wire.front = async (url, params, token) => {
    const route = twilio.routes.find((r) => r.method === 'POST' && r.path === new URL(url).pathname);
    if (!route) throw new Error(`the adapter has no route for ${url}`);
    const answer = await route.fetch(
      new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(token, url, params) }, body: new URLSearchParams(params).toString() }),
    );
    const text = await answer.text();
    if (!answer.ok) throw new Error(`the adapter's front answered ${answer.status} to ${url}`);
    return text;
  };
  const opened = await twilio.carrier.openAccount(h.world.subAccount('Acme').id);
  const found = wire.accounts.get(opened.account);
  if (!found) throw new Error('the adapter opened no subaccount');
  acme = found;
  for (const n of [plain, recorded]) await store.keepNumber({ number: n.number, ref: sid('PN'), numberSid: sid('PN'), accountSid: acme.sid });
  const port = h.fakes.carrierProvider as unknown as { control: (ref: string, change: Control) => Promise<unknown> };
  const fakeControl = port.control.bind(port);
  port.control = (ref, change) => (wire.calls.has(ref) ? twilio.carrier.control(ref, change) : fakeControl(ref, change));
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

const DEST = '+12025550143';
const notAnswered = (what: string) => `invalid_input: The call has not been answered yet, so there is nobody on it to ${what}.`;

const CONTROLS = (sam: string): [string, string, Record<string, unknown>][] => [
  ['mute', 'calls.update', { muted: true }],
  ['hold', 'calls.update', { onHold: true }],
  ['press keys for', 'calls.update', { digits: '1' }],
  ['transfer', 'calls.transfer', { to: { userId: sam } }],
  ['add a person to', 'calls.add-participant', { number: '+12025550188' }],
];

async function harnessCall(to = DEST): Promise<{ id: string; carried: { id: string; controls: { kind: string }[]; legs: { to: string }[] } }> {
  const mark = h.fakes.voice.calls.length;
  const call = ok<{ id: string; status: string }>(await rest(h).call('calls.start', { to, channelAccountId: plain.id }), 'calling');
  const carried = placedSince(h, mark)[0];
  if (!carried) throw new Error('the fake carrier placed no call');
  return { id: call.id, carried };
}

describe('in-call controls through the phone module', () => {
  it('regression: mute, hold, keys, a transfer and a person added, asked of a call still ringing, are each refused as not answered yet, and nothing reaches the carrier', async () => {
    const { id, carried } = await harnessCall();
    const seen: Record<string, string> = {};
    for (const [what, tool, input] of CONTROLS(h.world.user('Sam').id)) seen[what] = said(await rest(h).call(tool, { id, ...input }));
    const row = await callRow(h, id);
    expect({ seen, asked: carried.controls.map((c) => c.kind), legs: carried.legs.length, muted: row.data['muted'], onHold: row.data['onHold'] }).toEqual({
      seen: Object.fromEntries(CONTROLS('').map(([what]) => [what, notAnswered(what)])),
      asked: [],
      legs: 2,
      muted: false,
      onHold: false,
    });
    await h.fakes.voice.hangup(carried.id);
  });

  it('regression: the same five controls asked of an ended call are each refused "The call has ended." and nothing reaches the carrier', async () => {
    const { id, carried } = await harnessCall();
    await h.fakes.voice.answer(carried.id);
    await h.fakes.voice.hangup(carried.id);
    const before = carried.controls.length;
    const seen: Record<string, string> = {};
    for (const [what, tool, input] of CONTROLS(h.world.user('Sam').id)) seen[what] = said(await rest(h).call(tool, { id, ...input }));
    expect({ seen, asked: carried.controls.slice(before).map((c) => c.kind) }).toEqual({
      seen: Object.fromEntries(CONTROLS('').map(([what]) => [what, 'invalid_input: The call has ended.'])),
      asked: [],
    });
  });
});

describe('a number typed without its country code', () => {
  it('regression: in a GB Sub-account "07400123456" calls +447400123456, a transfer and a person added too; in a US one it, and "0740012345", are refused with the valid phone number words and nothing is sent', async () => {
    ok(await rest(h, OWNER, null).call('clients.update', { id: h.world.subAccount('Birch').id, country: 'GB' }), 'Birch is in the UK');
    const birch = await buy(h, 'Birch');
    const mark = h.fakes.voice.calls.length;
    const started = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('calls.start', { to: '07400123456', channelAccountId: birch.id }), 'calling 07400123456 from Birch');
    const carried = placedSince(h, mark)[0];
    if (!carried) throw new Error('the fake carrier placed no call from Birch');
    await h.fakes.voice.answer(carried.id);
    const sent = said(await rest(h, OWNER, 'Birch').call('calls.transfer', { id: started.id, to: { number: '07400 123457' } }));
    const added = said(await rest(h, OWNER, 'Birch').call('calls.add-participant', { id: started.id, number: '020 7946 0567' }));
    const legs = (carried.controls as { kind: string; leg?: { to: string } }[]).flatMap((c) => (c.kind === 'leg' && c.leg ? [c.leg.to] : []));
    await h.fakes.voice.hangup(carried.id);
    const usMark = h.fakes.voice.calls.length;
    const us = {
      uk: said(await rest(h).call('calls.start', { to: '07400123456', channelAccountId: plain.id })),
      short: said(await rest(h).call('calls.start', { to: '0740012345', channelAccountId: plain.id })),
    };
    expect({ to: carried.to, sent, added, legs, us, dialled: h.fakes.voice.calls.slice(usMark).map((c) => c.to) }).toEqual({
      to: '+447400123456',
      sent: 'ok',
      added: 'ok',
      legs: ['+447400123457', '+442079460567'],
      us: {
        uk: 'invalid_input: 07400123456 is not a valid phone number to call. A number in another country needs its country code, such as +44 7700 900123.',
        short: 'invalid_input: 0740012345 is not a valid phone number to call. A number in another country needs its country code, such as +44 7700 900123.',
      },
      dialled: [],
    });
  });

  it("regression: a Contact whose stored phone cannot be dialled is refused on contactId without the number shown, and nothing is sent", async () => {
    const who = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Short', phone: '+1 078 734 5421' }), 'adding a Contact with a short number');
    const mark = h.fakes.voice.calls.length;
    const called = await rest(h).call('calls.start', { contactId: who.id, channelAccountId: plain.id });
    expect({ called: said(called), dialled: h.fakes.voice.calls.slice(mark).length }).toEqual({
      called: "invalid_input: The Contact's phone number cannot be called as it is: it is not a complete number with its country code. Correct it on the Contact, then call again.",
      dialled: 0,
    });
  });
});

describe('local presence with numbers in other countries', () => {
  it("regression: a call to a US number goes from a North American number with its area code, never from a UK number whose digits after +44 read as one; the default takes it when none has", async () => {
    const as = rest(h, OWNER, 'Cedar');
    const us = await buy(h, 'Cedar');
    const liverpool = '+441514960123';
    h.fakes.carrier.offer([{ number: liverpool, country: 'GB', type: 'local', abilities: ['sms', 'voice'] }]);
    h.fakes.carrier.regulation('GB', 'local', null);
    ok(await as.call('phone-numbers.buy', { number: liverpool }), `buying ${liverpool} in Cedar`);
    ok(await as.call('phone-settings.update', { localPresence: true }), "turning Cedar's local presence on");
    const mark = h.fakes.voice.calls.length;
    ok(await as.call('calls.start', { to: '+14155550177' }), 'calling +14155550177 from Cedar');
    const carried = placedSince(h, mark)[0];
    if (!carried) throw new Error('the fake carrier placed no call from Cedar');
    await h.fakes.voice.hangup(carried.id);
    expect({ from: carried.from, default: us.number }).toEqual({ from: us.number, default: us.number });
  }, 60_000);
});

async function softphoneCall(to: string = DEST): Promise<{ id: string; sid: string }> {
  const { id, carried } = await harnessCall(to);
  return mirror(id, carried.id, plain, to);
}

async function mirror(id: string, callSid: string, number: Bought, to: string): Promise<{ id: string; sid: string }> {
  const softphone = ((await callRow(h, id)).data['legs'] as { to: string; userId: string | null }[]).find((l) => l.userId !== null);
  if (!softphone) throw new Error('the call rings no softphone');
  const user = softphone.to.replace(/^user:/, '').replace(/-/g, '');
  const row = await callRow(h, id);
  const records = (row.data['recording'] as { state: string }).state === 'recording';
  await store.keepCall({ callSid, accountSid: acme.sid, kind: 'user', number: number.number });
  const asked = `${HOOK}${VOICE_PATH}?${new URLSearchParams({ step: 'user', to, from: number.number, record: records ? '1' : '0', call: id }).toString()}`;
  if (!wire.front) throw new Error("the fake Twilio has no front");
  const dial = await wire.front(asked, { CallSid: callSid, AccountSid: acme.sid, From: number.number, To: `client:user_${user}`, CallStatus: 'in-progress', Direction: 'outbound-api', ApiVersion: '2010-04-01' }, acme.token);
  wire.place({ sid: callSid, account: acme.sid, from: number.number, softphone: `client:user_${user}`, to, dial });
  return { id, sid: callSid };
}

async function recordedCall(): Promise<{ id: string; sid: string }> {
  const mark = h.fakes.voice.calls.length;
  const call = ok<{ id: string }>(await rest(h).call('calls.start', { to: DEST, channelAccountId: recorded.id }), 'calling from the recorded number');
  const carried = placedSince(h, mark)[0];
  if (!carried) throw new Error('the fake carrier placed no call');
  return mirror(call.id, carried.id, recorded, DEST);
}

async function answer(call: { sid: string }): Promise<void> {
  await h.fakes.voice.answer(call.sid);
  await wire.answer(call.sid);
}

const participantAsks = (conference: string | undefined) => wire.asks.filter((a) => a.method === 'POST' && conference !== undefined && a.path.includes(`/Conferences/${conference}/Participants/`));

describe("in-call controls through Twilio's adapter", () => {
  it("regression: a mute asked the moment the call is answered mutes the User's own leg with one ask, though Twilio joins it to the conference only after the first read; a hold then holds the Contact", async () => {
    const call = await softphoneCall();
    await answer(call);
    const muted = said(await rest(h).call('calls.update', { id: call.id, muted: true }));
    const conference = wire.conferences.get(`call-${call.sid}`);
    const mutes = participantAsks(conference?.sid).filter((a) => a.form['Muted'] !== undefined);
    const held = said(await rest(h).call('calls.update', { id: call.id, onHold: true }));
    const row = await callRow(h, call.id);
    const parts = (conference?.participants ?? []).map((p) => `${p.label.startsWith('user:') ? 'user' : p.label}${p.muted ? ' muted' : ''}${p.hold ? ' held' : ''}`).sort();
    expect({ muted, mutes: mutes.length, held, parts, row: { muted: row.data['muted'], onHold: row.data['onHold'] } }).toEqual({
      muted: 'ok',
      mutes: 1,
      held: 'ok',
      parts: [`${DEST} held`, 'user muted'],
      row: { muted: true, onHold: true },
    });
  }, 60_000);

  it('regression: a mute on a call whose legs never join its conference, or whose own leg never does, is refused with the words for each after waiting for them', async () => {
    const never = await softphoneCall();
    await answer(never);
    wire.neverJoins.add(`call-${never.sid}`);
    const nobody = await twilio.carrier.control(never.sid, { kind: 'mute', on: true });
    const lost = await softphoneCall();
    await answer(lost);
    wire.actionsLost.add(lost.sid);
    const mine = await twilio.carrier.control(lost.sid, { kind: 'mute', on: true });
    expect({ nobody, mine }).toEqual({
      nobody: { ok: false, reason: 'Nobody has joined the call yet, so there is nobody on it to change. Try again once it is answered.', moved: true },
      mine: { ok: false, reason: 'Your line has not joined the call yet. Try again in a moment.', moved: true },
    });
  }, 60_000);

  it("regression: a recorded softphone call goes on being recorded once a mute moves its legs into the conference", async () => {
    const call = await recordedCall();
    await answer(call);
    const before = wire.recorded(call.sid);
    const muted = said(await rest(h).call('calls.update', { id: call.id, muted: true }));
    expect({ before, muted, after: wire.recorded(call.sid), kept: ((await callRow(h, call.id)).data['recording'] as { state: string }).state }).toEqual({ before: true, muted: 'ok', after: true, kept: 'recording' });
  }, 60_000);

  it('regression: a recording stopped while the call still rings is stopped as it starts when the Contact answers', async () => {
    const call = await recordedCall();
    const stopped = ok<{ recording: { state: string } }>(await rest(h).call('calls.recording.stop', { id: call.id }), 'stopping the recording');
    await answer(call);
    expect({ stopped: stopped.recording.state, recorded: wire.recorded(call.sid) }).toEqual({ stopped: 'stopped', recorded: false });
  }, 60_000);
});

describe('a country the carrier account may not call', () => {
  const FRANCE = '+33612345678';
  const words = `Calls to France are not switched on for this Sub-account, so ${FRANCE} was not called. An agency admin can switch them on in the phone settings.`;

  it('regression: Twilio refusing a call placed, or a leg added, to France with 21215 says calls to France are not switched on', async () => {
    const placed = await twilio.carrier.call({ from: plain.number, to: FRANCE, callerName: null, emergency: false, emergencyAddress: null, ringUser: null, record: false, notice: false });
    const call = await softphoneCall();
    await answer(call);
    const leg = await twilio.carrier.control(call.sid, { kind: 'leg', leg: { to: FRANCE, kind: 'participant' } });
    expect({ placed, leg }).toEqual({ placed: { ok: false, reason: words }, leg: { ok: false, reason: words, moved: true } });
  }, 60_000);

  it("regression: a softphone's own call to France whose Dial fails, with 13227 or with no code at all, keeps calls to France not switched on as its status detail", async () => {
    const details: string[] = [];
    for (const code of [{ ErrorCode: '13227' }, {}]) {
      const call = await softphoneCall(FRANCE);
      const parent = wire.calls.get(call.sid);
      if (!parent?.dial) throw new Error('the fake Twilio has no Dial');
      await wire.dialEnded(parent, parent.dial.child, 'failed', code);
      const row = await callRow(h, call.id);
      details.push(`${String(row.data['status'])}: ${String(row.data['statusDetail'])}`);
    }
    expect(details).toEqual([`failed: ${words}`, `failed: ${words}`]);
  }, 60_000);
});

describe("a Sub-account's carrier account and its parent's dialing permissions", () => {
  it('regression: the subaccount opened for a Sub-account the app creates is switched to its parent\'s dialing permissions, signed in as itself, and calls the UK as the parent may', async () => {
    const made = ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: 'Thames Dental', timeZone: 'Europe/London', country: 'GB' }), 'creating a Sub-account');
    const mark = wire.asks.length;
    const opened = await twilio.carrier.openAccount(made.id);
    const sub = wire.accounts.get(opened.account);
    const settings = wire.asks.slice(mark).filter((a) => a.host === 'voice.twilio.com' && a.path === '/v1/Settings');
    const number = '+14155550199';
    await store.keepNumber({ number, ref: sid('PN'), numberSid: sid('PN'), accountSid: opened.account });
    const placed = await twilio.carrier.call({ from: number, to: '+447400123456', callerName: null, emergency: false, emergencyAddress: null, ringUser: null, record: false, notice: false });
    expect({
      name: sub?.name,
      settings: settings.map((a) => ({ as: a.as === opened.account ? 'the subaccount' : a.as, own: a.password === sub?.token, form: a.form })),
      parentMay: wire.allows(PARENT, 'GB'),
      placed: placed.ok,
    }).toEqual({
      name: `mados ${made.id}`,
      settings: [{ as: 'the subaccount', own: true, form: { DialingPermissionsInheritance: 'true' } }],
      parentMay: true,
      placed: true,
    });
  }, 60_000);

  it('regression: inheritDialing switches every subaccount of ours named "mados " to its parent\'s permissions and leaves any other subaccount of the parent alone', async () => {
    const ours = wire.account(`mados ${h.world.subAccount('Birch').id}`);
    await store.keepAccount(ours.sid, PARENT);
    const theirs = wire.account('Another product of the parent');
    const mark = wire.asks.length;
    await twilio.inheritDialing();
    const switched = wire.asks.slice(mark).filter((a) => a.host === 'voice.twilio.com' && a.path === '/v1/Settings').map((a) => a.as);
    expect({ ours: switched.includes(ours.sid), theirs: switched.includes(theirs.sid), inherit: { ours: ours.inherit, theirs: theirs.inherit }, errors: wire.errors.filter((e) => /asked/.test(e)) }).toEqual({
      ours: true,
      theirs: false,
      inherit: { ours: true, theirs: false },
      errors: [],
    });
  }, 60_000);
});

describe('countries switched on for one Sub-account (phone-settings.call-countries.set)', () => {
  const GEORGIA = '+995555123456';
  const WARNING =
    "Calls to Georgia are now on. International calls are where toll fraud happens: someone who gets into an account can run up large bills calling premium numbers there. Keep the Wallet's spending caps on, and switch a country off when it is no longer needed.";
  const off = (country: string, number: string) => `Calls to ${country} are not switched on for this Sub-account, so ${number} was not called. An agency admin can switch them on in the phone settings.`;
  const asked: { subAccount: string; countries: readonly string[] }[] = [];
  let birch: Bought;
  let birchSid: string;
  const place = (from: string, to: string) => twilio.carrier.call({ from, to, callerName: null, emergency: false, emergencyAddress: null, ringUser: null, record: false, notice: false });
  const countriesOf = async (subAccount: string) => ok<{ callCountries: string[] }>(await rest(h, OWNER, subAccount).call('phone-settings.get', {}), `reading ${subAccount}'s phone settings`).callCountries;

  beforeAll(async () => {
    birch = await buy(h, 'Birch');
    const opened = await twilio.carrier.openAccount(h.world.subAccount('Birch').id);
    birchSid = opened.account;
    await store.keepNumber({ number: birch.number, ref: sid('PN'), numberSid: sid('PN'), accountSid: birchSid });
    const wireOf = new Map([
      [(await carrierAccountOf(h, 'Acme')).account, ['Acme', acme.sid]],
      [(await carrierAccountOf(h, 'Birch')).account, ['Birch', birchSid]],
    ]);
    const port = h.fakes.carrierProvider as unknown as { callCountries?: (account: string, countries: readonly string[]) => Promise<{ ok: true } | { ok: false; reason: string }> };
    port.callCountries = (account, countries) => {
      const found = wireOf.get(account);
      if (!found) return Promise.resolve({ ok: false, reason: `the test knows no subaccount for ${account}` });
      asked.push({ subAccount: found[0] ?? '', countries: [...countries] });
      return twilio.carrier.callCountries(found[1] ?? '', countries);
    };
  }, 120_000);

  it('regression: a User without manage-settings in phone is refused, and the carrier is asked nothing', async () => {
    const before = asked.length;
    const sam = await rest(h, 'Sam', 'Acme').call('phone-settings.call-countries.set', { countries: ['GE'] });
    expect({ code: sam.ok ? 'ok' : sam.error.code, asked: asked.slice(before), countries: await countriesOf('Acme') }).toEqual({ code: 'forbidden', asked: [], countries: [] });
  }, 60_000);

  it('regression: switching Georgia on answers the toll-fraud warning with the list, and the same list again warns of nothing and changes nothing', async () => {
    const before = asked.length;
    const first = ok<{ callCountries: string[]; warning: string | null }>(await rest(h).call('phone-settings.call-countries.set', { countries: ['GE'] }), 'switching Georgia on');
    const again = ok<{ callCountries: string[]; warning: string | null }>(await rest(h).call('phone-settings.call-countries.set', { countries: ['ge'] }), 'the same list again');
    expect({ first, again, asked: asked.slice(before), countries: await countriesOf('Acme') }).toEqual({
      first: { callCountries: ['GE'], warning: WARNING },
      again: { callCountries: ['GE'], warning: null },
      asked: [{ subAccount: 'Acme', countries: ['GE'] }],
      countries: ['GE'],
    });
  }, 60_000);

  it("regression: the subaccount then keeps its own list, signed in as itself: its parent's countries and Georgia on, France still off; a country the carrier does not list is refused and changes nothing", async () => {
    const from = plain.number;
    const bulk = wire.asks.filter((a) => a.path === '/v1/DialingPermissions/BulkCountryUpdates');
    const unknown = said(await rest(h).call('phone-settings.call-countries.set', { countries: ['GE', 'ZZ'] }));
    expect({
      inherit: acme.inherit,
      on: LISTED.filter((c) => wire.allows(acme.sid, c)),
      signed: [...new Set(bulk.map((a) => (a.as === acme.sid && a.password === acme.token ? 'the subaccount' : a.as)))],
      georgia: (await place(from, GEORGIA)).ok,
      france: await place(from, '+33612345678'),
      unknown,
      countries: await countriesOf('Acme'),
    }).toEqual({
      inherit: false,
      on: ['CA', 'GB', 'GE', 'US'],
      signed: ['the subaccount'],
      georgia: true,
      france: { ok: false, reason: off('France', '+33612345678') },
      unknown: 'invalid_input: The carrier did not change the countries: The carrier calls no country ZZ.',
      countries: ['GE'],
    });
  }, 60_000);

  it("regression: Acme's own list changes nothing of Birch's: Birch's settings list no country, its subaccount still follows the parent, and its call to Georgia is refused as not switched on", async () => {
    const birchAccount = wire.accounts.get(birchSid);
    expect({
      countries: await countriesOf('Birch'),
      inherit: birchAccount?.inherit,
      georgia: await place(birch.number, GEORGIA),
      parentGeorgia: wire.allows(PARENT, 'GE'),
    }).toEqual({ countries: [], inherit: true, georgia: { ok: false, reason: off('Georgia', GEORGIA) }, parentGeorgia: false });
  }, 60_000);

  it('regression: an empty list has the subaccount follow its parent again, and calls to Georgia are refused once more', async () => {
    const cleared = ok<{ callCountries: string[]; warning: string | null }>(await rest(h).call('phone-settings.call-countries.set', { countries: [] }), 'switching every country off');
    expect({ cleared, inherit: acme.inherit, georgia: await place(plain.number, GEORGIA) }).toEqual({
      cleared: { callCountries: [], warning: null },
      inherit: true,
      georgia: { ok: false, reason: off('Georgia', GEORGIA) },
    });
  }, 60_000);
});
