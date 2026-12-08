// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { findProviderConnection } from '@mados/db';
import { postgresFileStore } from '@mados/records';
import { createPhone } from '@mados/phone';
import { createPlatform } from '@mados/platform-module';
import { createTelnyxVoice, telnyxVoiceHealth } from '@mados/api/telnyx-voice';
import { telnyxVoiceStore } from '@mados/api/telnyx-voice-store';
import { telnyxVoiceEventRoute, telnyxVoiceRedirect } from '@mados/api/telnyx-voice-events';
import { boot, defaultTools } from '../src/index.ts';
import { draftAgent, onChannel } from './attack-ai.ts';
import { fund } from './attack-email.ts';
import { key, live, manual } from './attack-workflows.ts';
import { ADDRESS, ok, rest } from './attack-phone.ts';
import { displayPhone } from '@mados/shared/phone';
import { createTelnyx } from '@mados/api/telnyx';
import type { AwsTransport } from '@mados/email';

const BASE = 'https://voice.example';
const NUMBER = '+12025550141';
const OTHER = '+12025550142';
const ORG = 'local-organization';
const APP = '123456789';
const SECOND_APP = '9876543';
const KEYS = { apiKey: 'sample-telnyx-key', publicKey: Buffer.alloc(32, 9).toString('base64'), voiceApplicationId: APP };
const selected = { id: APP, active: true, webhook_api_version: '2', webhook_event_url: BASE + '/telnyx/voice' };
type Wire = Parameters<AwsTransport>[0];
type Outcome = Awaited<ReturnType<AwsTransport>>;
const reply = (data: unknown, status = 200): Outcome => ({ kind: 'answered', answer: { status, body: JSON.stringify({ data }), headers: {} } });

function inventory(application: typeof selected = selected, withMessaging = true, messagingStatus = 200) {
  const requests: Wire[] = [];
  const port = createTelnyx({
    hookBase: BASE, eventKey: Buffer.alloc(32, 1), putMedia: () => Promise.resolve('unused'),
    transport: wire => {
      requests.push(wire);
      expect(wire.host).toBe('api.telnyx.com');
      expect(wire.method).toBe('GET');
      expect(wire.headers['authorization']).toBe('Bearer ' + KEYS.apiKey);
      const path = wire.path.split('?')[0];
      if (path === '/v2/call_control_applications/' + APP) return Promise.resolve(reply(application));
      if (path === '/v2/phone_numbers') return Promise.resolve(reply([
        { phone_number: NUMBER, status: 'active', connection_id: APP }, { phone_number: OTHER, status: 'active', connection_id: SECOND_APP },
      ]));
      expect(path).toBe('/v2/phone_numbers/messaging');
      return Promise.resolve(reply((withMessaging ? [NUMBER, OTHER] : []).map(phone_number => ({ phone_number, organization_id: ORG, features: {}, messaging_profile_id: null })), messagingStatus));
    },
  });
  return { port, requests };
}

it('connects only the owned number attached to the active v2 Call Control application, including a voice-only line', async () => {
  const unit = inventory();
  expect(await unit.port.verify(KEYS)).toMatchObject({ ok: true, numbers: [NUMBER], lines: [{number: NUMBER, abilities: ['voice'], voiceConnectionId: APP}] });
  expect(unit.requests).toHaveLength(3);
  const onlyMessaging = inventory();
  expect(await onlyMessaging.port.verify({ apiKey: KEYS.apiKey, publicKey: KEYS.publicKey })).toMatchObject({ ok: true, numbers: [], lines: [] });
  expect(onlyMessaging.requests).toHaveLength(2);
});

it.each([
  { ...selected, active: false }, { ...selected, id: SECOND_APP }, { ...selected, webhook_api_version: '1' },
  { ...selected, webhook_event_url: 'https://another-cell.example/telnyx/voice' },
])('requires the existing application and exact cell callback before importing its number', async application => {
  const unit = inventory(application);
  expect(await unit.port.verify(KEYS)).toMatchObject({ ok: false });
  expect(unit.requests.every(wire => wire.method === 'GET')).toBe(true);
});

it('discovers an owned voice-only number when the account has no messaging inventory at all', async () => {
  const unit = inventory(selected, false);
  expect(await inventory(selected, false, 403).port.verify(KEYS)).toMatchObject({ ok: true, numbers: [NUMBER] });
  expect(await unit.port.verify(KEYS)).toMatchObject({ ok: true, numbers: [NUMBER], lines: [{ number: NUMBER, abilities: ['voice'], voiceConnectionId: APP }], events: { provider: 'telnyx', account: 'voice-app:' + APP } });
});


type Call = { id: string; status: string };
async function voiceFixture() {
  const native = generateKeyPairSync('ed25519');
  const keys = { ...KEYS, publicKey: native.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') };
  const sent: Wire[] = [];
  const mode = { lost: false, failure: null as number | null, beforeGuestReply: undefined as (() => Promise<void>) | undefined };
  const recordingStart = { beforeReply: undefined as (() => Promise<void>) | undefined };
  const transport: AwsTransport = wire => {
    expect(wire.host).toBe('api.telnyx.com');
    expect(wire.headers['authorization']).toBe('Bearer ' + keys.apiKey);
    sent.push(wire);
    if (wire.path.endsWith('/actions/record_start') && recordingStart.beforeReply) {
      return recordingStart.beforeReply().then(() => reply({}));
    }
    if (wire.path === '/v2/calls' && mode.beforeGuestReply && (JSON.parse(wire.body.toString()) as { link_to?: string }).link_to) {
      const ref = 'fake-control-' + sent.length;
      return mode.beforeGuestReply().then(() => reply({ call_control_id: ref }));
    }
    if (mode.failure !== null) return Promise.resolve(reply({}, mode.failure));
    if (mode.lost) return Promise.resolve({ kind: 'uncertain' });
    return Promise.resolve(reply({ call_control_id: 'fake-control-' + sent.length }));
  };
  const catalog = inventory(selected, false);
  let providerHealth: ReturnType<typeof telnyxVoiceHealth> | undefined;
  const healthErrors: unknown[] = [];
  const makeVoice = (store: ReturnType<typeof telnyxVoiceStore>) => createTelnyxVoice({
    store, eventKey: Buffer.alloc(32, 12), hookBase: BASE, transport, sipDomain: 'sip.rooms.fake',
    credentialsRefused: async (line, id) => { if (providerHealth) await providerHealth(line, id); },
    onError: error => healthErrors.push(error),
  });
  let redirect: ReturnType<typeof telnyxVoiceRedirect>;
  const h = await boot({ engine: true, dispatch: false, tools: deps => {
    const store = telnyxVoiceStore(deps.pools.migrator, deps.sideDb);
    const voice = makeVoice(store);
    const phone = createPhone({ pools: deps.pools, db: deps.db, now: deps.now, carrier: voice.wrap(deps.fakes.carrierProvider, (...args) => redirect(...args)), files: postgresFileStore(deps.pools.migrator),
      links: { publicUrl: (_where, fileId) => 'https://sounds.example/files/' + fileId } });
    const platform = createPlatform({ pools: deps.pools, db: deps.db, now: deps.now, sendEmail: () => Promise.resolve(),
      ownProviders: { verify: (_kind, _provider, keys) => catalog.port.verify(keys) } });
    const overrides = [...phone.tools, ...platform.tools.filter(tool => tool.name.startsWith('own-providers.'))];
    const names = new Set(overrides.map(tool => tool.name));
    return [...defaultTools(deps).filter(tool => !names.has(tool.name)), ...overrides];
  } });
  try {
    providerHealth = telnyxVoiceHealth({
      findConnection: (provider, ref) => findProviderConnection(h.pools.app, provider, ref),
      deliver: (path, body) => h.fetch('https://' + h.world.brand('Harbor Digital').host + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
    });
    const admin = rest(h, 'Acme Admin');
    const saved = ok<{ id: string }>(await admin.call('own-providers.connect', { kind: 'phone', provider: 'telnyx', keys, accepted: { wordingVersion: 'own-phone-carrier-v1' } }), 'register the fake voice account');
    const number = ok<{ numbers: { number: string; id: string }[] }>(await admin.call('phone-numbers.list', {}), 'list the imported number').numbers.find(row => row.number === NUMBER);
    if (!number) throw new Error('expected the imported number');
    const input = { channelAccountId: number.id, to: OTHER, callType: 'ai' };
    const store = telnyxVoiceStore(h.pools.migrator, h.db);
    const voice = makeVoice(store);
    redirect = telnyxVoiceRedirect({ store, voice, now: () => h.clock.now(),
      findConnection: (provider, ref) => findProviderConnection(h.pools.app, provider, ref),
      deliver: (path, body) => h.fetch('https://' + h.world.brand('Harbor Digital').host + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
    });
    const content = Buffer.from('synthetic voicemail recording');
    const wav = Buffer.from('524946462800000057415645666d74201000000001000100401f0000803e000002001000646174610400000000000000', 'hex');
    const media = new Map([
      ['https://recordings.example/message.mp3', { bytes: content, contentType: 'audio/mpeg' }],
      ['https://recordings.example/library.wav', { bytes: wav, contentType: 'application/octet-stream' }],
    ]);
    const getRecording = vi.fn((url: URL) => Promise.resolve(media.get(url.href) ?? null));
    const route = telnyxVoiceEventRoute({ store, voice, now: () => h.clock.now(), getRecording,
      findConnection: (provider, ref) => findProviderConnection(h.pools.app, provider, ref),
      deliver: (path, text) => h.fetch('https://' + h.world.brand('Harbor Digital').host + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text }),
    });
    const hook = (type: string, id: string, at: number, extra: Record<string, unknown> = {}) => {
      const raw = JSON.stringify({ data: { id, event_type: type, occurred_at: new Date(at).toISOString(), payload: {
        connection_id: APP, call_leg_id: 'synthetic-leg-1', call_control_id: 'fake-control-1', from: NUMBER, to: OTHER, ...extra,
      } } });
      const ts = String(Math.floor(h.clock.now() / 1_000));
      const signature = sign(null, Buffer.from(ts + '|' + raw), native.privateKey).toString('base64');
      return route(new Request(BASE + '/telnyx/voice', { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'telnyx-timestamp': ts, 'telnyx-signature-ed25519': signature } }));
    };
    const place = (operationId: string) => admin.call('calls.start', input, { operationId });
    return { h, admin, number, saved, place, hook, sent, makeVoice, store, voice, content, wav, getRecording, mode, recordingStart, healthErrors };
  } catch (error) {
    await h.close();
    throw error;
  }
}

async function withVoice(use: (fixture: Awaited<ReturnType<typeof voiceFixture>>) => Promise<void>) {
  const fixture = await voiceFixture();
  try { await use(fixture); } finally { await fixture.h.close(); }
}

it('keeps browser dialing on the selected line when a business has both Telnyx and a supported handset line', () => withVoice(async ({ h, admin, sent }) => {
  const desk = '+12025550168';
  await fund(h);
  h.fakes.carrier.offer([{ number: desk, country: 'US', type: 'local', abilities: ['voice', 'sms'] }]);
  const supported = ok<{ id: string }>(await admin.call('phone-numbers.buy', { number: desk, name: 'Office desk', emergencyAddress: ADDRESS }), 'connect a supported test line');
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme', phone: { width: 390, height: 844 } });
  const requests: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/calls/start') {
      const body = request.postDataJSON() as { input?: { channelAccountId: string }; channelAccountId?: string };
      const fromId = body.input?.channelAccountId ?? body.channelAccountId;
      if (typeof fromId !== 'string') throw new Error('The browser must name the selected caller ID');
      requests.push(fromId);
    }
  });
  try {
    await page.goto(browser.path('Acme', 'conversations/calls'));
    await page.getByTestId('softphone-toggle').click();
    const dialer = page.getByTestId('dialer');
    const from = dialer.getByTestId('dial-from');
    const to = dialer.getByTestId('dial-number');
    const call = dialer.getByTestId('dial-call');
    await from.click();
    await page.getByRole('option', { name: /0141/ }).click();
    await to.fill(OTHER);
    expect(await call.isDisabled(), 'Telnyx has no browser handset').toBe(true);
    expect(await dialer.innerText()).toMatch(/browser/i);
    await to.press('Enter');
    expect(await from.innerText()).toContain(displayPhone(NUMBER));
    await from.click();
    await page.getByRole('option', { name: /Office desk/ }).click();
    expect(await to.inputValue()).toBe(OTHER);
    expect(await call.isEnabled()).toBe(true);
    const answer = page.waitForResponse(r => new URL(r.url()).pathname === '/api/calls/start' && r.request().method() === 'POST');
    await call.click();
    expect((await answer).status()).toBe(200);
    expect(requests).toEqual([supported.id]);
    expect(h.fakes.voice.calls.filter(c => c.to === OTHER)).toHaveLength(1);
    expect(sent).toHaveLength(0);
  } finally {
    await page.context().close();
  }
}), 180_000);

it('plays the published and restored menu recording while callers choose a digit, after the recording notice', () => withVoice(async ({ h, admin, number, hook, sent }) => {
  const place = h.world.subAccount('Acme');
  const greeting = (sample: number) => {
    const wav = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex');
    wav.writeInt16LE(sample, 44);
    return { audio: { fileName: 'menu.wav', contentType: 'audio/wav', contentBase64: wav.toString('base64') } };
  };
  const first = greeting(412);
  const second = greeting(620);
  const menu = ok<{ id: string }>(await admin.call('ivr.create', { numberId: number.id, name: 'Workshop phone menu', menu: { greeting: first, retries: 1, options: [{ key: '2', target: { kind: 'voicemail' } }], noInput: { kind: 'voicemail' } } }), 'draft recorded menu');
  const publish = async () => ok(await admin.call('ivr.publish', { id: menu.id }), 'publish the menu');
  await publish();
  ok(await admin.call('phone-numbers.update', { id: number.id, recording: { record: true } }), 'enable the incoming recording notice');

  const openMenu = async (suffix: string, wav: typeof first, routeDigits: boolean) => {
    const inbound = { direction: 'incoming', from: OTHER, to: NUMBER, call_leg_id: 'menu-leg-' + suffix, call_control_id: 'menu-call-' + suffix };
    const last = () => ({
      action: sent.at(-1)?.path.split('/').at(-1),
      body: JSON.parse(sent.at(-1)!.body.toString()) as { client_state: string; payload: string; audio_url: string },
    });
    const callback = async (type: string, state = '', digits = '', eventId = randomUUID()) => {
      const reply = await hook(type, eventId, h.clock.now(), { ...inbound, client_state: state, digits });
      expect(reply.status, await reply.text()).toBe(204);
    };
    await callback('call.initiated');
    expect(last().action).toBe('answer');
    await callback('call.answered', last().body.client_state);
    const notice = last();
    expect(notice).toMatchObject({ action: 'speak', body: { payload: 'This call is recorded.' } });
    const noticeEvent = randomUUID();
    await callback('call.speak.ended', notice.body.client_state, '', noticeEvent);
    const n = sent.length;
    await callback('call.speak.ended', notice.body.client_state, '', noticeEvent);
    expect(sent).toHaveLength(n);
    const gather = last();
    expect(gather.action).toBe('gather_using_audio');
    const fileId = new URL(gather.body.audio_url).pathname.split('/').at(-1);
    const blob = await h.pools.admin.query<{ content: Buffer }>(
      `SELECT b.content FROM owned_files f JOIN record_file_blobs b USING (sub_account_id, account_id, storage_key)
       WHERE f.account_id=$1 AND f.sub_account_id=$2 AND f.owner_kind='phone-menu-greeting' AND f.owner_id=$3
         AND f.id=$4 AND f.content_type='audio/wav' AND f.deleted_at IS NULL`, [place.accountId, place.id, menu.id, fileId],
    );
    expect(blob.rows.map(row => row.content.toString('base64'))).toEqual([wav.audio.contentBase64]);
    if (routeDigits) {
      await callback('call.gather.ended', gather.body.client_state, '9');
      expect(last()).toMatchObject({ action: 'speak', body: { payload: 'Sorry, that is not an option.' } });
      await callback('call.speak.ended', last().body.client_state);
      expect(last()).toMatchObject({ action: 'gather_using_audio', body: { audio_url: gather.body.audio_url } });
      await callback('call.gather.ended', last().body.client_state, '2');
      expect(last().action).toBe('speak');
      expect(last().body.payload).toMatch(/leave a message/i);
    }
    return gather.body.audio_url;
  };

  const firstUrl = await openMenu('spring', first, true);
  ok(await admin.call('ivr.update', { id: menu.id, menu: { greeting: second } }), 'replace the menu recording');
  await publish();
  expect(await openMenu('summer', second, false)).not.toBe(firstUrl);
  ok(await admin.call('ivr.versions.restore', { id: menu.id, version: 1 }), 'restore the first recording');
  expect(await openMenu('autumn', first, false)).toBe(firstUrl);
}), 180_000);

for (const reason of ['no input', 'failed workflow'] as const) {
  it('offers the second published menu on the same leg after ' + reason + ' and accepts only its current gathering', () => withVoice(async ({ h, admin, number, sent, hook }) => {
    const caller = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Workshop visitor', phone: OTHER }), 'create the caller');
    const createMenu = async (name: string, prompt: string, digit: string) => ok<{id: string}>(await admin.call('ivr.create', {
      name, numberId: number.id, menu: { greeting: { text: prompt }, options: [{ key: digit, target: { kind: 'voicemail' } }], retries: 0 },
    }), 'draft ' + name);
    const first = await createMenu('Reception', 'Press three for the workshop.', '1');
    const second = await createMenu('Scheduling', 'Press two to leave the scheduler a message.', '2');
    ok(await admin.call('ivr.publish', { id: second.id }), 'publish the destination menu');
    ok(await admin.call('ivr.update', { id: first.id, menu: { options: [{ key: '3', target: { kind: 'menu', ivrId: first.id } }], noInput: { kind: 'menu', ivrId: second.id } } }), 'set the destination menu');
    ok(await admin.call('ivr.publish', { id: first.id }), 'publish the answering menu');
    let workflowId: string | null = null;
    if (reason === 'failed workflow') {
      const step = key('invalid-address');
      const definition = manual([{ id: step, kind: 'tool', tool: 'contacts.update', input: { id: '{{record.id}}', email: 'not an email' } }, { id: key('route'), kind: 'phone-menu', transferTo: { option: '3' } }]);
      const flow = await live(h, { ...definition, triggers: [{ id: key('third'), kind: 'phone-menu.option', options: { channelAccountId: number.id, option: '3' }, filter: null, start: step }] }, admin);
      workflowId = flow.id;
    }
    const inbound = { direction: 'incoming', from: OTHER, to: NUMBER, call_control_id: 'menu-visitor', call_leg_id: 'menu-visitor-leg' };
    const event = async (type: string, id: string, state: string, extra: Record<string, unknown> = {}) => {
      const response = await hook(type, id, h.clock.now(), { ...inbound, client_state: state, ...extra });
      expect(response.status, await response.text()).toBe(204);
    };
    const commands = (action: string) => sent.filter(w => w.path === '/v2/calls/menu-visitor/actions/' + action);
    const body = (w: Wire) => JSON.parse(w.body.toString()) as { client_state: string; payload: string };
    await event('call.initiated', 'incoming', '');
    expect(commands('answer')).toHaveLength(1);
    await event('call.answered', 'answered', body(commands('answer')[0]!).client_state);
    const asked = () => commands('gather_using_speak').map(body);
    expect(asked().map(x => x.payload)).toEqual(['Press three for the workshop.']);
    const original = asked()[0]!.client_state;
    const choice = reason === 'failed workflow' ? { digits: '3', status: 'valid' } : { digits: '', status: 'no_input' };
    await event('call.gather.ended', 'choice', original, choice);
    await h.engine?.settle();
    if (workflowId) {
      const enrollments = await h.pools.admin.query('SELECT id FROM workflow_enrollments WHERE workflow_id=$1 AND record_id=$2', [workflowId, caller.id]);
      expect(enrollments.rowCount).toBe(1);
    }
    const destination = 'Press two to leave the scheduler a message.';
    await expect.poll(() => asked().at(-1)?.payload, { timeout: 8000 }).toBe(destination);
    expect(asked().filter(greeting => greeting.payload === destination)).toHaveLength(1);
    const current = asked().at(-1)!.client_state;
    expect(current).not.toBe(original);
    const before = sent.length;
    await event('call.gather.ended', 'choice', original, choice);
    await event('call.gather.ended', 'stale-key', original, { digits: '2', status: 'valid' });
    expect(sent).toHaveLength(before);
    for (const id of ['destination-key', 'destination-key']) await event('call.gather.ended', id, current, { digits: '2', status: 'valid' });
    expect(commands('speak')).toHaveLength(1);
    const prompt = body(commands('speak')[0]!);
    expect(prompt.payload).toMatch(/leave a message/i);
    await event('call.speak.ended', 'prompt-ended', prompt.client_state, { status: 'completed' });
    expect(commands('record_start')).toHaveLength(1);
    expect(sent.every(w => w.path.startsWith('/v2/calls/menu-visitor/actions/'))).toBe(true);
  }), 150_000);
}

it('places a synthetic call, applies its signed status and keeps a lost acknowledgement from redialling', () => withVoice(async ({ h, admin, saved, place, hook, sent, makeVoice, store, voice, mode }) => {
  const op = randomUUID();
  const call = ok<Call>(await place(op), 'place a synthetic direct call');
  expect(sent.map(w => w.path), JSON.stringify(call)).toEqual(['/v2/calls']);
  const body = JSON.parse(sent[0]!.body.toString()) as { client_state: string; command_id: string };
  expect(body).toMatchObject({ connection_id: APP, from: NUMBER, to: OTHER, webhook_url: BASE + '/telnyx/voice', retry_on_timeout: false });
  expect(body.command_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(ok<Call>(await place(op), 'repeat the completed operation').id).toBe(call.id);
  expect(sent).toHaveLength(1);
  const status = async () => ok<{ calls: Call[] }>(await admin.call('calls.list', { direction: 'outbound' }), 'read the phone call log').calls.find(row => row.id === call.id)?.status;
  const live = await hook('call.answered', 'answered-one', h.clock.now(), { client_state: body.client_state });
  expect(live.status, await live.text()).toBe(204);
  expect(await status()).toBe('in-progress');
  const endTime = h.clock.now() + 30_000;
  for (let attempt = 0; attempt < 2; attempt++) {
    const end = await hook('call.hangup', 'ended-one', endTime, { hangup_cause: 'normal_clearing', client_state: body.client_state });
    expect(end.status, await end.text()).toBe(204);
  }
  expect(await status()).toBe('completed');
  expect(sent.map(w => w.path)).toEqual(['/v2/calls', '/v2/calls/fake-control-1/actions/hangup']);

  const { line } = await store.byCall(call.id);
  if (!line) throw new Error('expected the persisted own line');
  const request = { from: NUMBER, to: OTHER, account: line.organization, callId: call.id, ringUser: null, record: false, notice: false, callerName: null, emergency: false, emergencyAddress: null };
  expect(await makeVoice(store).dial(line, request)).toMatchObject({ ok: true, ref: 'telnyx:fake-control-1' });
  expect((await voice.dial(line, { ...request, emergency: true })).ok).toBe(false);
  expect((await voice.dial(line, { ...request, ringUser: 'synthetic-browser' })).ok).toBe(false);
  expect(sent).toHaveLength(2);
  mode.lost = true;
  const lostOp = randomUUID();
  const pending = ok<Call>(await place(lostOp), 'place with a simulated lost response');
  expect(sent).toHaveLength(3);
  expect(pending.status).toBe('queued');
  expect(await makeVoice(store).dial(line, { ...request, callId: pending.id })).toMatchObject({ ok: false, unknown: true });
  expect(ok<Call>(await place(lostOp), 'repeat the uncertain operation').id).toBe(pending.id);
  expect(sent).toHaveLength(3);
  expect(h.fakes.voice.calls).toHaveLength(0);
  ok(await admin.call('own-providers.disconnect', { id: saved.id }), 'disconnect the carrier');
  expect((await store.byCall(call.id)).line).toBeNull();
}), 180_000);

it('records an incoming voicemail once and serves its original bytes from the scoped call log', () => withVoice(async ({ h, admin, number, hook, sent, content }) => {
  ok(await admin.call('phone-numbers.update', { id: number.id, routing: { ring: { kind: 'voicemail' } } }), 'send incoming calls to voicemail');
  const inbound = { direction: 'incoming', from: OTHER, to: NUMBER, client_state: '', call_control_id: 'fake-inbound', call_leg_id: 'synthetic-inbound-leg' };
  const initial = sent.length;
  for (let delivery = 0; delivery < 2; delivery++) {
    const incoming = await hook('call.initiated', 'call-arrived', h.clock.now(), inbound);
    expect(incoming.status, await incoming.text()).toBe(204);
  }
  expect(sent.slice(initial).map(w => w.path)).toEqual(['/v2/calls/fake-inbound/actions/answer']);
  const answer = JSON.parse(sent[initial]!.body.toString()) as { client_state: string };
  const listened = await hook('call.answered', 'call-opened', h.clock.now(), { ...inbound, client_state: answer.client_state });
  expect(listened.status, await listened.text()).toBe(204);
  expect(sent[initial + 1]?.path).toBe('/v2/calls/fake-inbound/actions/speak');
  const spoken = JSON.parse(sent[initial + 1]!.body.toString()) as { client_state: string; payload: string };
  expect(spoken.payload).toMatch(/message/i);
  const prompted = await hook('call.speak.ended', 'message-prompt-finished', h.clock.now(), { ...inbound, client_state: spoken.client_state });
  expect(prompted.status, await prompted.text()).toBe(204);
  expect(sent[initial + 2]?.path).toBe('/v2/calls/fake-inbound/actions/record_start');
  const incomingCalls = ok<{ calls: { id: string; from: string; to: string }[] }>(await admin.call('calls.list', { direction: 'inbound' }), 'read the incoming call');
  const callIn = incomingCalls.calls.filter(call => call.from === OTHER && call.to === NUMBER);
  expect(callIn).toHaveLength(1);
  const endedAt = h.clock.now();
  const recorded = { ...inbound, client_state: spoken.client_state, recording_urls: { mp3: 'https://recordings.example/message.mp3' },
    recording_started_at: new Date(endedAt - 8000).toISOString(), recording_ended_at: new Date(endedAt).toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    const savedAudio = await hook('call.recording.saved', 'first-voicemail', endedAt, recorded);
    expect(savedAudio.status, await savedAudio.text()).toBe(204);
  }
  const media = ok<{ ready: boolean; durationSeconds: number; url: string }>(await admin.call('calls.recording.get', { callId: callIn[0]!.id }), 'open the synthetic voicemail');
  expect(media).toMatchObject({ ready: true, durationSeconds: 8 });
  const downloaded = await h.fetch(media.url, { method: 'GET', headers: {} });
  expect(downloaded.status).toBe(200);
  expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(content);
  const copies = await h.pools.admin.query('SELECT id FROM owned_files WHERE owner_id=$1', [callIn[0]!.id]);
  expect(copies.rowCount).toBe(1);
}), 180_000);

it.each([
  { notice: true, playback: 'completed' },
  { notice: false, playback: 'completed' },
  { notice: false, playback: 'file_not_found' },
])('plays a saved voicemail greeting and respects the notice and playback result ($notice, $playback)', ({ notice, playback }) => withVoice(async ({ h, admin, number, hook, sent }) => {
  ok(await admin.call('voicemail.greeting.set', { numberId: number.id, audio: {
    fileName: 'welcome.wav', contentType: 'audio/wav', contentBase64: Buffer.from('RIFFsyntheticWAVE').toString('base64'),
  } }), 'save a greeting for the imported number');
  const file = await h.pools.admin.query<{ id: string }>('SELECT id FROM owned_files WHERE owner_id=$1', [number.id]);
  expect(file.rows).toHaveLength(1);
  ok(await admin.call('phone-numbers.update', { id: number.id, routing: { ring: { kind: 'voicemail' } }, recording: { record: notice } }), 'route calls to this greeting');
  const inbound = { direction: 'incoming', from: OTHER, to: NUMBER, call_leg_id: 'visitor-leg', call_control_id: 'visitor-control' };
  const receive = async (event: string, clientState = '', status = '') => {
    const response = await hook(event, randomUUID(), h.clock.now(), { ...inbound, client_state: clientState, status });
    expect(response.status, await response.text()).toBe(204);
  };
  const actions = () => sent.map(w => w.path.split('/').at(-1));
  const body = () => JSON.parse(sent.at(-1)!.body.toString()) as { client_state: string; payload: string; audio_url: string };
  await receive('call.initiated');
  expect(actions()).toEqual(['answer']);
  await receive('call.answered', body().client_state);
  if (notice) {
    expect(actions()).toEqual(['answer', 'speak']);
    expect(body().payload).toMatch(/call is recorded/i);
    const noticeState = body().client_state;
    await receive('call.speak.ended', noticeState, 'cancelled');
    expect(actions()).toEqual(['answer', 'speak']);
    await receive('call.speak.ended', noticeState, 'completed');
  }
  const beforeRecording = notice ? ['answer', 'speak', 'playback_start'] : ['answer', 'playback_start'];
  expect(actions()).toEqual(beforeRecording);
  expect(body().audio_url).toBe('https://sounds.example/files/' + file.rows[0]!.id);
  const playing = body().client_state;
  await receive('call.playback.ended', playing, 'cancelled');
  expect(actions()).toEqual(beforeRecording);
  await receive('call.playback.ended', playing, playback);
  if (playback === 'file_not_found') {
    expect(actions()).toEqual([...beforeRecording, 'speak']);
    expect(body().payload).toMatch(/leave a message/i);
    const fallback = body().client_state;
    await receive('call.speak.ended', fallback, 'completed');
    await receive('call.speak.ended', fallback, 'completed');
    expect(actions()).toEqual([...beforeRecording, 'speak', 'record_start']);
  } else {
    await receive('call.playback.ended', playing, 'completed');
    expect(actions()).toEqual([...beforeRecording, 'record_start']);
  }
  expect(body()).toMatchObject({ channels: 'single', format: 'mp3', play_beep: true });
}), 180_000);

async function prepareRoom({ h, admin, number }: Awaited<ReturnType<typeof voiceFixture>>, first: 'room' | 'phone' = 'room', recording = false) {
  if (first === 'room') Object.assign(h.fakes.roomsProvider, { signal: () => Promise.resolve() });
  await fund(h);
  const agent = await draftAgent(h, 'Synthetic library phone', { instructions: { prompt: 'Confirm a library appointment.' } });
  ok(await admin.call('live-ai-agents.voice.set', { id: agent.id, on: true, ...(recording ? { recording: true } : {}) }), 'enable the synthetic agent’s phone');
  ok(await admin.call('live-ai-agents.publish', { id: agent.id }), 'publish the synthetic voice agent');
  await onChannel(h, agent.id, number.id);
  const guestNumber = '+12025550143';
  const guest = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Mara', phone: guestNumber }), 'create an appointment guest');
  ok(await admin.call('consent.record', { contactId: guest.id, destination: { phone: guestNumber }, channel: 'call', purpose: 'marketing', source: 'synthetic-form', wording: 'Please call about my appointment.' }), 'record synthetic call consent');
  const start = async () => ok<{ started: { callId: string }[]; skipped: unknown[] }>(await admin.call('live-ai-agents.outbound.start', {
    id: agent.id, contactIds: [guest.id], channel: 'call', channelAccountId: number.id, purpose: 'marketing',
  }), 'place the appointment call through the synthetic voice room');
  return { start, guestNumber, contactId: guest.id, agentId: agent.id };
}

it('waits for the synthetic voice room before calling the person once', () => withVoice(async fixture => {
  const { h, hook, sent } = fixture;
  const { start, guestNumber } = await prepareRoom(fixture);
  const roomAt = sent.length;
  const room = await start();
  expect(room.skipped, JSON.stringify(room)).toEqual([]);
  expect(room.started[0]?.callId).toBeTruthy();
  await h.engine?.settle();
  expect(sent.slice(roomAt).map(w => w.path)).toEqual(['/v2/calls']);
  const firstLeg = JSON.parse(sent[roomAt]!.body.toString()) as { to: string; client_state: string };
  expect(firstLeg.to).toMatch(/^sip:[^@]+@sip\.rooms\.fake$/);
  const roomRef = 'fake-control-' + (roomAt + 1);
  for (let attempt = 0; attempt < 2; attempt++) {
    const joined = await hook('call.answered', 'synthetic-room-ready', h.clock.now(), { from: NUMBER, to: firstLeg.to,
      call_leg_id: 'room-leg', call_control_id: roomRef, client_state: firstLeg.client_state });
    expect(joined.status, await joined.text()).toBe(204);
  }
  expect(sent.slice(roomAt).map(w => w.path)).toEqual(['/v2/calls', '/v2/calls']);
  const personLeg = JSON.parse(sent[roomAt + 1]!.body.toString()) as { to: string; link_to: string };
  expect(personLeg).toMatchObject({ to: guestNumber, link_to: roomRef, bridge_on_answer: true });
}), 180_000);

it('reports a credential refusal that occurred while a real Live AI call was opening its room', () => withVoice(async fixture => {
  const { h, saved, mode, sent, healthErrors } = fixture;
  const { start } = await prepareRoom(fixture);
  mode.failure = 401;
  const result = await start();
  expect(result.started).toHaveLength(0);
  expect(result.skipped).toHaveLength(1);
  expect(sent.map(w => w.path)).toEqual(['/v2/calls']);
  expect(healthErrors, JSON.stringify(h.unexpectedErrors.map(entry => entry.error instanceof Error ? entry.error.message : entry.error))).toEqual([]);
  const events = await h.pools.admin.query("SELECT record_id FROM outbox_events WHERE event_type='provider.credentials-refused' AND record_id=$1", [saved.id]);
  expect(events.rowCount).toBe(1);
}), 180_000);

it('reports a refused account credential once through the signed Phone callback', () => withVoice(async ({ h, saved, place, mode, healthErrors }) => {
  const refusals = async () => (await h.pools.admin.query("SELECT record_id FROM outbox_events WHERE event_type='provider.credentials-refused' AND record_id=$1", [saved.id])).rowCount;
  mode.failure = 400;
  expect(ok<Call>(await place(randomUUID()), 'a refused destination').status).toBe('failed');
  expect(await refusals()).toBe(0);
  mode.failure = 401;
  const auth = randomUUID();
  expect(ok<Call>(await place(auth), 'a synthetic expired credential').status).toBe('failed');
  expect(ok<Call>(await place(auth), 'replay the refused operation').status).toBe('failed');
  expect(healthErrors).toEqual([]);
  expect(await refusals()).toBe(1);
}), 180_000);

it('retains the acknowledged dial and its leg under the business after an Account handover', () => withVoice(async ({ h, place, sent, hook, store, makeVoice }) => {
  const call = ok<Call>(await place(randomUUID()), 'place before the Account handover');
  expect(sent).toHaveLength(1);
  const client = JSON.parse(sent[0]!.body.toString()) as { client_state: string };
  const leg = await hook('call.initiated', 'existing-leg-rings', h.clock.now(), { client_state: client.client_state });
  expect(leg.status, await leg.text()).toBe(204);
  const before = await store.byLeg(APP, 'synthetic-leg-1');
  expect(before?.callId).toBe(call.id);
  const afterAccount = h.world.account('Juniper').id;
  await h.pools.admin.query("UPDATE accounts SET kind='agency' WHERE id=$1", [afterAccount]);
  const offer = ok<{ id: string }>(await rest(h, 'Owner of Harbor', null).call('handovers.start', {
    subAccountId: h.world.subAccount('Acme').id, toAccountId: afterAccount,
  }), 'offer the synthetic business');
  ok(await rest(h, 'Owner of Juniper', null).call('handovers.accept', { id: offer.id }), 'accept the business with its carrier');
  const stored = await store.byLeg(APP, 'synthetic-leg-1');
  expect(stored).toMatchObject({ callId: call.id, ref: 'telnyx:fake-control-1', line: { accountId: afterAccount } });
  if (!stored) throw new Error('the moved call leg is missing');
  const replay = await makeVoice(store).dial(stored.line, { from: NUMBER, to: OTHER, account: stored.line.organization, callId: call.id,
    ringUser: null, record: false, notice: false, callerName: null, emergency: false, emergencyAddress: null });
  expect(replay).toMatchObject({ ok: true, ref: 'telnyx:fake-control-1' });
  expect(sent).toHaveLength(1);
}), 180_000);

it('commits the outbound guest and voice session before dialling, then brings the answered guest into one room', () => withVoice(async fixture => {
  const { h, admin, hook, sent } = fixture;
  const engine = h.engine;
  if (!engine) throw new Error('phone-first verification requires the event worker');
  const { start, guestNumber, contactId } = await prepareRoom(fixture, 'phone');
  const releaseDial = engine.relay.hold(event => event.kind === 'business' && event.type === 'phone.call.native-dial-ready');
  const before = sent.length;
  try {
    const outbound = await start();
    expect(outbound.skipped).toEqual([]);
    expect(outbound.started).toHaveLength(1);
    await engine.settle();
    expect(sent.slice(before)).toEqual([]);
    const linked = await h.pools.admin.query<{ phone_call_id: string; room: string }>(
      'SELECT phone_call_id, room FROM ai_voice_calls WHERE contact_id=$1 AND direction=$2', [contactId, 'outbound']);
    expect(linked.rows).toHaveLength(1);
    expect(linked.rows[0]?.phone_call_id).toBeTruthy();
    releaseDial();
    await engine.relay.release(events => [...events, ...events]);
    await engine.settle();
    const dials = sent.slice(before).filter(wire => wire.path === '/v2/calls');
    const calls = ok<{ calls: (Call & { statusDetail: string | null })[] }>(await admin.call('calls.list', { direction: 'outbound' }), 'read the phone log');
    const current = calls.calls.find(row => row.id === linked.rows[0]?.phone_call_id);
    expect(dials, JSON.stringify({ status: current?.status, detail: current?.statusDetail, errors: h.unexpectedErrors.map(e => String(e.error)) })).toHaveLength(1);
    const dial = JSON.parse(dials[0]!.body.toString()) as { to: string; client_state: string };
    expect(dial.to).toBe(guestNumber);
    const ref = 'fake-control-' + (before + 1);
    for (const eventId of ['guest-answered', 'guest-answered', 'guest-answered-again']) {
      const answer = await hook('call.answered', eventId, h.clock.now(), {
        from: NUMBER, to: guestNumber, client_state: dial.client_state, call_leg_id: 'guest-phone-first-leg', call_control_id: ref,
      });
      expect(answer.status, await answer.text()).toBe(204);
      await engine.settle();
    }
    const transfers = sent.slice(before).filter(wire => wire.path.endsWith('/actions/transfer'));
    expect(transfers).toHaveLength(1);
    const transfer = JSON.parse(transfers[0]!.body.toString()) as { to: string };
    expect(transfer.to).toContain('@sip.rooms.fake');
    expect(sent.slice(before).filter(wire => wire.path === '/v2/calls')).toHaveLength(1);
  } finally { releaseDial(); }
}), 180_000);

for (const action of ['cancel', 'change the number'] as const) {
  it('does not dial after staff ' + action + ' before the phone worker runs', () => withVoice(async fixture => {
    const { h, admin, sent } = fixture;
    const engine = h.engine;
    if (!engine) throw new Error('phone-first verification requires the event worker');
    const { start, contactId } = await prepareRoom(fixture, 'phone');
    const releaseDial = engine.relay.hold(event => event.kind === 'business' && event.type === 'phone.call.native-dial-ready');
    const before = sent.length;
    try {
      const outbound = await start();
      expect(outbound.started).toHaveLength(1);
      await engine.settle();
      const linked = await h.pools.admin.query<{ phone_call_id: string }>('SELECT phone_call_id FROM ai_voice_calls WHERE contact_id=$1 AND direction=$2', [contactId, 'outbound']);
      const id = linked.rows[0]?.phone_call_id;
      if (!id) throw new Error('missing Phone Call for the guest');
      if (action === 'cancel') ok(await admin.call('calls.hangup', { id }), 'cancel the queued Call');
      else ok(await admin.call('contacts.update', { id: contactId, phone: '+12025550146' }), 'correct the guest phone before dialling');
      releaseDial();
      await engine.relay.release(events => [...events, ...events]);
      await engine.settle();
      expect(sent.slice(before).filter(wire => wire.path === '/v2/calls')).toEqual([]);
      const log = ok<{ calls: Call[] }>(await admin.call('calls.list', { direction: 'outbound' }), 'read the finished Call');
      expect(log.calls.find(call => call.id === id)?.status).toBe('failed');
      const session = await h.pools.admin.query<{ state: string }>('SELECT state FROM ai_voice_calls WHERE phone_call_id=$1 AND contact_id=$2', [id, contactId]);
      expect(session.rows).toEqual([{ state: 'ended' }]);
    } finally { releaseDial(); }
  }), 180_000);
}

for (const first of ['room', 'phone'] as const) {
  it('notifies the ' + first + '-first agent room once after the called person’s voicemail greeting ends', () => withVoice(async fixture => {
    const { h, hook, sent } = fixture;
    const { start, guestNumber, contactId } = await prepareRoom(fixture, first);
    const before = sent.length;
    const outbound = await start();
    expect(outbound.skipped).toEqual([]);
    await h.engine?.settle();
    const rooms = await h.pools.admin.query<{ room: string }>('SELECT room FROM ai_voice_calls WHERE contact_id=$1', [contactId]);
    expect(rooms.rows).toHaveLength(1);
    const notified = vi.fn<(room: string, signal: object) => Promise<void>>().mockResolvedValue(undefined);
    Object.assign(h.fakes.roomsProvider, { signal: notified });
    type Dial = { to: string; client_state: string; answering_machine_detection?: string };
    const sendEvent = async (name: string, id: string, dial: Dial, ref: string, leg: string, result?: string) => {
      const answer = await hook(name, id, h.clock.now(), { from: NUMBER, to: dial.to, client_state: dial.client_state,
        call_control_id: ref, call_leg_id: leg, ...(result ? { result } : {}) });
      expect(answer.status, await answer.text()).toBe(204);
      await h.engine?.settle();
    };
    if (first === 'room') {
      const setup = JSON.parse(sent[before]!.body.toString()) as Dial;
      expect(setup.to).toContain('@sip.rooms.fake');
      expect(setup.answering_machine_detection).toBeUndefined();
      const ref = 'fake-control-' + (before + 1);
      await sendEvent('call.answered', 'room-answered', setup, ref, 'setup-leg');
      await sendEvent('call.machine.greeting.ended', 'room-greeting', setup, ref, 'setup-leg', 'ended');
      expect(notified).not.toHaveBeenCalled();
    }
    const guestIndex = sent.findIndex((wire, i) => i >= before && wire.path === '/v2/calls' && (JSON.parse(wire.body.toString()) as Dial).to === guestNumber);
    expect(guestIndex).toBeGreaterThanOrEqual(before);
    const guest = JSON.parse(sent[guestIndex]!.body.toString()) as Dial;
    expect(guest.answering_machine_detection).toBe('greeting_end');
    const ref = 'fake-control-' + (guestIndex + 1);
    await sendEvent('call.answered', 'guest-answered', guest, ref, 'guest-leg');
    for (const result of ['human','not_sure','machine']) {
      await sendEvent('call.machine.detection.ended', 'early-' + result, guest, ref, 'guest-leg', result);
    }
    await sendEvent('call.machine.greeting.ended', 'uncertain', guest, ref, 'guest-leg', 'not_sure');
    expect(notified.mock.calls.filter(([,signal]) => 'machine' in signal)).toEqual([]);
    for (const [id,result] of [['greeting','ended'],['greeting','ended'],['beep','beep_detected']] as const) {
      await sendEvent('call.machine.greeting.ended', id, guest, ref, 'guest-leg', result);
    }
    expect(notified.mock.calls.filter(([,signal]) => 'machine' in signal)).toEqual([[rooms.rows[0]!.room,{machine:true}]]);
  }), 180_000);
}

for (const fallback of ['voicemail','reject'] as const) {
  it('returns an inbound native menu to ' + fallback + ' on the original leg when its workflow cannot complete', () => withVoice(async ({ h, admin, number, hook, sent }) => {
    const caller = ok<{ id: string }>(await admin.call('contacts.create', { firstName:'Workshop caller', phone: OTHER }), 'create the expected caller');
    const menu = ok<{ id: string }>(await admin.call('ivr.create', { numberId:number.id, name:'Workshop menu', menu:{
      greeting:{text:'Press 3 for your appointment.'}, options:[{key:'1',target:{kind:'voicemail'}}], retries:0, noInput:{kind:fallback},
    } }), 'set up the local phone menu');
    ok(await admin.call('ivr.update', { id:menu.id, menu:{options:[{key:'1',target:{kind:'voicemail'}},{key:'3',target:{kind:'menu',ivrId:menu.id}}]} }), 'route the appointment choice');
    ok(await admin.call('ivr.publish',{id:menu.id}),'activate the local menu');
    const fail = key('invalid-email');
    const definition = manual([{id:fail,kind:'tool',tool:'contacts.update',input:{id:'{{record.id}}',email:'not an email'}},
      {id:key('onward'),kind:'phone-menu',transferTo:{option:'1'}}]);
    const workflow=await live(h,{...definition,triggers:[{id:key('option'),kind:'phone-menu.option',options:{channelAccountId:number.id,option:'3'},filter:null,start:fail}]},admin);
    const start=sent.length;
    const inbound={direction:'incoming',from:OTHER,to:NUMBER,call_control_id:'workshop-inbound',call_leg_id:'workshop-leg'};
    const fire=async(name:string,event:string,state:string,extra:Record<string,unknown>={})=>{
      const answer=await hook(name,event,h.clock.now(),{...inbound,client_state:state,...extra});
      expect(answer.status,await answer.text()).toBe(204);
    };
    const commands=()=>sent.slice(start).filter(w=>w.path.startsWith('/v2/calls/workshop-inbound/actions/'));
    const named=(action:string)=>commands().filter(w=>w.path.endsWith('/actions/'+action));
    const stateOf=(wire:Wire)=> (JSON.parse(wire.body.toString()) as {client_state:string}).client_state;
    await fire('call.initiated','incoming','');
    expect(named('answer')).toHaveLength(1);
    await fire('call.answered','answered',stateOf(named('answer')[0]!));
    expect(named('gather_using_speak')).toHaveLength(1);
    const gather=stateOf(named('gather_using_speak')[0]!);
    await fire('call.gather.ended','pressed-three',gather,{digits:'3',status:'valid'});
    await h.engine?.settle();
    const enroll=await h.pools.admin.query('SELECT id FROM workflow_enrollments WHERE workflow_id=$1 AND record_id=$2',[workflow.id,caller.id]);
    expect(enroll.rowCount).toBe(1);
    const outcome=fallback==='voicemail'?'speak':'hangup';
    await expect.poll(()=>named(outcome).length,{timeout:8000}).toBe(1);
    const count=commands().length;
    await fire('call.gather.ended','delayed-gather',gather,{digits:'',status:'cancelled'});
    expect(commands().length).toBe(count);
    if(fallback==='voicemail'){
      const greeting=named('speak')[0]!;
      expect(named('gather_stop')).toHaveLength(1);
      expect(commands().indexOf(named('gather_stop')[0]!)).toBeLessThan(commands().indexOf(greeting));
      await fire('call.speak.ended','greeting-ended',stateOf(greeting));
      await fire('call.speak.ended','greeting-ended',stateOf(greeting));
      expect(named('record_start')).toHaveLength(1);
    }
    expect(sent.slice(start).filter(w=>w.path==='/v2/calls')).toEqual([]);
  }),150_000);
}

for (const result of ['user_busy', 'no_answer', 'call_rejected', 'answered'] as const) {
  it('keeps the incoming caller on the original leg after the forwarded office reports ' + result, () => withVoice(async ({ h, admin, number, sent, hook }) => {
    const office = '+12025550147';
    const alternate = '+12025550148';
    const caller = { direction: 'incoming', from: OTHER, to: NUMBER, call_control_id: 'office-caller', call_leg_id: 'caller-leg' };
    ok(await admin.call('phone-numbers.update', {
      id: number.id,
      forwarding: { when: 'always', to: office },
      routing: result === 'no_answer' ? { ringSeconds: 37, unanswered: { kind: 'number', number: alternate } } : { unanswered: { kind: 'voicemail' } },
    }), 'forward calls to the synthetic office');
    const action = (name: string) => sent.filter(w => w.path === '/v2/calls/office-caller/actions/' + name);
    const data = (wire: Wire) => JSON.parse(wire.body.toString()) as { client_state: string; target_leg_client_state: string; to: string; timeout_secs: number; payload: string };
    const event = async (type: string, id: string, fields: Record<string, unknown>) => {
      const response = await hook(type, id, h.clock.now(), fields);
      expect(response.status, await response.text()).toBe(204);
    };
    await event('call.initiated', 'arrived', { ...caller, client_state: '' });
    expect(action('answer')).toHaveLength(1);
    await event('call.answered', 'incoming-answered', { ...caller, client_state: data(action('answer')[0]!).client_state });
    expect(action('transfer').map(w => data(w).to)).toEqual([office]);
    expect(data(action('transfer')[0]!).timeout_secs).toBe(result === 'no_answer' ? 37 : 20);
    const target = data(action('transfer')[0]!).target_leg_client_state;
    expect(target).toBeTruthy();
    const officeLeg = { direction: 'outgoing', from: NUMBER, to: office, call_control_id: 'office-desk', call_leg_id: 'desk-leg', client_state: target };
    if (result === 'answered') {
      await event('call.answered', 'office-answered', officeLeg);
      const before = sent.length;
      await event('call.hangup', 'office-done', { ...officeLeg, hangup_cause: 'normal_clearing' });
      await event('call.hangup', 'office-done-again', { ...officeLeg, hangup_cause: 'user_busy' });
      expect(sent).toHaveLength(before);
      expect(action('speak')).toHaveLength(0);
      expect(action('record_start')).toHaveLength(0);
      return;
    }
    const failed = { ...officeLeg, hangup_cause: result };
    for (const receipt of ['office-failed', 'office-failed', 'delayed-office-failure']) await event('call.hangup', receipt, failed);
    if (result === 'no_answer') {
      expect(action('transfer').map(w => data(w).to)).toEqual([office, alternate]);
      expect(data(action('transfer')[1]!).timeout_secs).toBe(37);
      const next = data(action('transfer')[1]!).target_leg_client_state;
      expect(next).not.toBe(target);
      expect(action('speak')).toHaveLength(0);
      const alternateLeg = { ...officeLeg, to: alternate, call_control_id: 'second-office', call_leg_id: 'second-leg', client_state: next, hangup_cause: 'user_busy' };
      for (const receipt of ['alternate-failed', 'another-alternate-failure']) await event('call.hangup', receipt, alternateLeg);
    }
    expect(action('speak')).toHaveLength(1);
    const greeting = data(action('speak')[0]!);
    expect(greeting.payload).toMatch(/leave a message/i);
    expect(action('record_start')).toHaveLength(0);
    for (const receipt of ['greeting-complete', 'greeting-reported-again'])
      await event('call.speak.ended', receipt, { ...caller, client_state: greeting.client_state, status: 'completed' });
    expect(action('record_start')).toHaveLength(1);
    expect(action('transfer')).toHaveLength(result === 'no_answer' ? 2 : 1);
    expect(sent.every(w => w.path.startsWith('/v2/calls/office-caller/actions/'))).toBe(true);
  }), 150000);
}

it('stops the still-listening menu and calls its office once when the triggered workflow fails', () => withVoice(async ({ h, admin, number, sent, hook }) => {
  const office = '+12025550184';
  const caller = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Workshop guest', phone: OTHER }), 'create the caller');
  ok(await admin.call('phone-numbers.update', { id: number.id, routing: { unanswered: { kind: 'voicemail' } } }), 'keep a busy office caller on the line');
  const menu = ok<{ id: string }>(await admin.call('ivr.create', { name: 'Workshop reception', numberId: number.id, menu: {
    greeting: { text: 'Press three for reception.' }, options: [{ key: '1', target: { kind: 'voicemail' } }], retries: 0, noInput: { kind: 'number', number: office },
  } }), 'draft the reception menu');
  ok(await admin.call('ivr.update', { id: menu.id, menu: { options: [{ key: '3', target: { kind: 'menu', ivrId: menu.id } }] } }), 'listen again for the receptionist');
  ok(await admin.call('ivr.publish', { id: menu.id }), 'publish the menu');
  const start = key('email');
  const steps = manual([{ id: start, kind: 'tool', tool: 'contacts.update', input: { id: '{{record.id}}', email: 'unfinished' } },
    { id: key('return'), kind: 'phone-menu', transferTo: { option: '3' } }]);
  const workflow = await live(h, { ...steps, triggers: [{ id: key('three'), kind: 'phone-menu.option', options: { channelAccountId: number.id, option: '3' }, filter: null, start }] }, admin);
  const inbound = { direction: 'incoming', from: OTHER, to: NUMBER, call_control_id: 'studio-guest', call_leg_id: 'original-leg' };
  const receive = async (type: string, event: string, state: string, extra: Record<string, unknown> = {}) => {
    const response = await hook(type, event, h.clock.now(), { ...inbound, client_state: state, ...extra });
    expect(response.status, await response.text()).toBe(204);
  };
  const commands = (name: string) => sent.filter(w => w.path === '/v2/calls/studio-guest/actions/' + name);
  const body = (w: Wire) => JSON.parse(w.body.toString()) as { client_state: string; target_leg_client_state: string; to: string; payload: string };
  await receive('call.initiated', 'inbound', '');
  await receive('call.answered', 'picked-up', body(commands('answer')[0]!).client_state);
  const initial = body(commands('gather_using_speak')[0]!).client_state;
  await receive('call.gather.ended', 'key-three', initial, { status: 'valid', digits: '3' });
  await h.engine!.settle();
  expect((await h.pools.admin.query('SELECT id FROM workflow_enrollments WHERE workflow_id=$1 AND record_id=$2', [workflow.id, caller.id])).rowCount).toBe(1);
  expect(commands('transfer')).toHaveLength(1);
  const transfer = commands('transfer')[0]!;
  expect(body(transfer).to).toBe(office);
  expect(commands('gather_stop')).toHaveLength(1);
  expect(sent.indexOf(commands('gather_stop')[0]!)).toBeLessThan(sent.indexOf(transfer));
  const attempts = sent.length;
  await receive('call.gather.ended', 'key-three', initial, { status: 'valid', digits: '3' });
  for (const [index, greeting] of commands('gather_using_speak').entries()) {
    await receive('call.gather.ended', 'late-gather-' + index, body(greeting).client_state, { status: 'valid', digits: '3' });
  }
  expect(sent.length).toBe(attempts);
  const child = { direction: 'outgoing', from: NUMBER, to: office, call_control_id: 'studio-desk', call_leg_id: 'desk-leg', hangup_cause: 'user_busy' };
  await receive('call.hangup', 'desk-busy', body(transfer).target_leg_client_state, child);
  await receive('call.hangup', 'desk-busy-again', body(transfer).target_leg_client_state, child);
  expect(commands('transfer')).toHaveLength(1);
  expect(commands('speak')).toHaveLength(1);
  expect(body(commands('speak')[0]!).payload).toMatch(/leave a message/i);
  expect(sent.every(w => w.path.startsWith('/v2/calls/studio-guest/actions/'))).toBe(true);
}), 150_000);

it.each(['ordinary first', 'voicemail first', 'ordinary download in progress'] as const)(
  'keeps only the caller’s message in voicemail with %s', order => withVoice(async ({ h, admin, number, sent, hook, getRecording }) => {
    const office = '+12025550186';
    const ordinary = Buffer.from('Simulated initial clinic conversation.');
    const message = Buffer.from('Simulated message recorded after the beep.');
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    getRecording.mockImplementation(async url => {
      if (url.href === 'https://recordings.example/whole.mp3') {
        if (order === 'ordinary download in progress') { began.resolve(); await release.promise; }
        return { bytes: ordinary, contentType: 'audio/mpeg' };
      }
      return url.href === 'https://recordings.example/after-beep.mp3' ? { bytes: message, contentType: 'audio/mpeg' } : null;
    });
    ok(await admin.call('phone-numbers.update', { id: number.id, recording: { record: true },
      forwarding: { when: 'always', to: office }, routing: { unanswered: { kind: 'voicemail' } },
    }), 'record the call and offer voicemail if the clinic is busy');
    const original = { direction: 'incoming', from: OTHER, to: NUMBER, call_control_id: 'clinic-caller', call_leg_id: 'clinic-caller-leg' };
    const event = async (type: string, id: string, extra: Record<string, unknown> = {}) => {
      const response = await hook(type, id, h.clock.now(), { ...original, ...extra });
      expect(response.status, await response.text()).toBe(204);
    };
    const actions = (name: string) => sent.filter(wire => wire.path === '/v2/calls/clinic-caller/actions/' + name)
      .map(wire => JSON.parse(wire.body.toString()) as { client_state: string; channels: string; play_beep?: boolean; payload?: string; target_leg_client_state?: string });
    const saved = (kind: 'single' | 'dual', id: string) => {
      const length = kind === 'single' ? 9 : 41;
      return event('call.recording.saved', id, {
        call_control_id: undefined, channels: kind,
        recording_started_at: new Date(h.clock.now() - 1000 * length).toISOString(), recording_ended_at: new Date(h.clock.now()).toISOString(),
        recording_urls: { mp3: 'https://recordings.example/' + (kind === 'single' ? 'after-beep' : 'whole') + '.mp3' },
      });
    };
    await event('call.initiated', 'arrives');
    await event('call.answered', 'picked-up', { client_state: actions('answer')[0]!.client_state });
    const notice = actions('speak')[0]!;
    expect(notice.payload).toMatch(/recorded/i);
    await event('call.speak.ended', 'notice-played', { client_state: notice.client_state, status: 'completed' });
    expect(actions('record_start').map(action => action.channels)).toEqual(['dual']);
    const transfer = actions('transfer')[0]!;
    let download: Promise<void> | undefined;
    try {
      if (order === 'ordinary download in progress') { download = saved('dual', 'whole-capture'); await began.promise; }
      await event('call.hangup', 'staff-busy', { direction: 'outgoing', from: NUMBER, to: office, call_control_id: 'desk-phone', call_leg_id: 'desk-leg',
        client_state: transfer.target_leg_client_state, hangup_cause: 'user_busy' });
      const prompt = actions('speak').at(-1)!;
      expect(prompt.payload).toMatch(/leave a message/i);
      await event('call.speak.ended', 'ready-for-message', { client_state: prompt.client_state, status: 'completed' });
      expect(actions('record_start').at(-1)).toMatchObject({ channels: 'single', play_beep: true });
      if (order === 'ordinary first') await saved('dual', 'whole-capture');
      await saved('single', 'caller-message');
      if (order === 'voicemail first') await saved('dual', 'whole-capture');
      await saved('single', 'caller-message');
    } finally { release.resolve(); await download; }
    const calls = ok<{ calls: { id: string }[] }>(await admin.call('calls.list', { direction: 'inbound' }), 'list the resulting call');
    expect(calls.calls).toHaveLength(1);
    const id = calls.calls[0]!.id;
    const recorded = ok<{ ready: boolean; durationSeconds: number; url: string }>(await admin.call('calls.recording.get', { callId: id }), 'listen to this caller’s message');
    expect(recorded).toMatchObject({ ready: true, durationSeconds: 9 });
    const response = await h.fetch(recorded.url, { method: 'GET', headers: {} });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(message);
    const notices = await h.pools.admin.query("SELECT event_id FROM outbox_events WHERE event_type='phone.voicemail.left' AND record_id=$1", [id]);
    expect(notices.rowCount).toBe(1);
  }), 180_000,
);

async function recordedGuest(fixture: Awaited<ReturnType<typeof voiceFixture>>) {
  const { h, admin, number, hook, sent } = fixture;
  ok(await admin.call('phone-numbers.update', { id: number.id, recording: { record: true } }), 'enable recording on the synthetic business line');
  const { start, guestNumber, agentId, contactId } = await prepareRoom(fixture, 'room', true);
  const startAt = sent.length;
  const { started } = await start();
  expect(started).toHaveLength(1);
  await h.engine?.settle();
  const room = JSON.parse(sent[startAt]!.body.toString()) as { to: string; client_state: string };
  const answer = async (type: string, key: string, payload: Record<string, unknown>) => {
    const response = await hook(type, key, h.clock.now(), payload);
    expect(response.status, await response.text()).toBe(204);
  };
  await answer('call.answered', 'library-room', { to: room.to, call_leg_id: 'studio-room', call_control_id: 'fake-control-' + (startAt + 1), client_state: room.client_state });
  const person = JSON.parse(sent[startAt + 1]!.body.toString()) as { record: string; record_channels: string; to: string; client_state: string };
  expect(person).toMatchObject({ record: 'record-from-answer', record_channels: 'dual', to: guestNumber });
  const leg = { from: NUMBER, to: guestNumber, call_leg_id: 'studio-guest', call_control_id: 'fake-control-' + (startAt + 2), client_state: person.client_state };
  await answer('call.answered', 'guest-joined', leg);
  return { callId: started[0]!.callId, leg, answer, guestNumber, agentId, contactId };
}

it.each(['private', 'public'] as const)('plays the original %s WAV on the opted-in outbound Call', origin => withVoice(async fixture => {
  const { h, admin, wav, getRecording } = fixture;
  const { callId, leg, answer } = await recordedGuest(fixture);
  await answer('call.hangup', 'guest-finished', { ...leg, hangup_cause: 'normal_clearing' });

  const source = 'https://recordings.example/library.wav';
  const urls = origin === 'private'
    ? { recording_urls: { wav: source }, public_recording_urls: { mp3: 'https://recordings.example/message.mp3' } }
    : { recording_urls: {}, public_recording_urls: { wav: source } };
  const saved = { ...leg, ...urls, channels: 'dual', recording_started_at: new Date(h.clock.now() - 7000).toISOString(), recording_ended_at: new Date(h.clock.now()).toISOString() };
  await answer('call.recording.saved', 'library-recording', saved);
  await answer('call.recording.saved', 'library-recording', saved);
  const media = ok<{ url: string; ready: boolean; durationSeconds: number }>(await admin.call('calls.recording.get', { callId }), 'open the recording on the same Call');
  expect(media).toMatchObject({ ready: true, durationSeconds: 7 });
  const download = await h.fetch(media.url, { method: 'GET', headers: {} });
  expect(download.status).toBe(200);
  expect(download.headers.get('content-type')).toMatch(/^audio\/wav\b/);
  expect(Buffer.from(await download.arrayBuffer())).toEqual(wav);
  expect(new Set(getRecording.mock.calls.map(([url]) => url.href))).toEqual(new Set([source]));
  expect((await h.pools.admin.query('SELECT id FROM owned_files WHERE owner_id=$1', [callId])).rowCount).toBe(1);
}), 180_000);

it.each(['before', 'after'] as const)('keeps the recorded file duration in the agent log when received %s hangup', timing => withVoice(async fixture => {
  const { h, admin, wav } = fixture;
  const { callId, leg, answer, guestNumber, agentId, contactId } = await recordedGuest(fixture);
  const voiceRoom = h.fakes.rooms.rooms[0];
  if (!voiceRoom) throw new Error('The synthetic outbound guest has no room');
  const { project, secret } = h.fakes.roomsProvider.project();
  const live = JSON.stringify({ id: randomUUID(), type: 'room', data: { room: voiceRoom.name, event: 'live' } });
  const body = JSON.stringify({ provider: 'livekit', connection: project, payload: live, signature: createHmac('sha256', secret).update(live).digest('hex') });
  const reported = await h.fakes.webhook('livekit', () => ({ body, headers: { 'content-type': 'application/json' } }));
  expect(reported.status, reported.body).toBe(200);
  const answeredAt = h.clock.now();
  await h.clock.advance(7_000);
  ok(await admin.call('calls.recording.stop', { id: callId }), 'staff keeps only the recorded part of this call');

  const source = 'https://recordings.example/library.wav';
  const saved = { ...leg, recording_urls: { wav: source }, channels: 'dual', recording_started_at: new Date(h.clock.now() - 7000).toISOString(), recording_ended_at: new Date(h.clock.now()).toISOString() };
  const file = () => answer('call.recording.saved', 'library-recording', saved);
  type Entry = { id: string; callId: string; endedAt: string | null; recording: { fileId: string | null; seconds: number } | null };
  const history = ok<{ entries: Entry[] }>(await admin.call('live-ai-agents.log.list', { id: agentId, contactId }), 'locate the staff-visible call').entries;
  const entry = history.find(item => item.callId === callId);
  if (!entry) throw new Error('No history entry for the placed call');
  const details = async () => ok<Entry>(await admin.call('live-ai-agents.log.get', { id: entry.id }), 'read the recorded portion in the agent history');
  let earlyFile: string | null = null;
  if (timing === 'before') {
    await file();
    const early = (await details()).recording;
    expect(early?.seconds).toBe(7);
    earlyFile = early?.fileId ?? null;
    expect(typeof earlyFile).toBe('string');
  }
  await h.clock.advance(35_000);
  await h.fakes.rooms.leave(voiceRoom.name, 'phone:' + guestNumber);
  await answer('call.hangup', 'guest-finished', { ...leg, hangup_cause: 'normal_clearing' });
  await h.engine?.settle();
  const endedAt = (await details()).endedAt;
  expect(endedAt && Date.parse(endedAt) - answeredAt).toBeGreaterThanOrEqual(40_000);
  if (timing === 'after') await file();
  const filed = (await details()).recording;
  expect(filed?.seconds).toBe(7);
  expect(typeof filed?.fileId).toBe('string');
  if (earlyFile) expect(filed?.fileId).toBe(earlyFile);
  await file();
  expect((await details()).recording).toEqual(filed);
  const playback = ok<{ url: string; ready: boolean }>(await admin.call('calls.recording.get', { callId }), 'play the audio referred to by the agent history');
  expect(playback.ready).toBe(true);
  const response = await h.fetch(playback.url, { method: 'GET', headers: {} });
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(wav);
}), 180_000);

for (const phase of ['preparing', 'dial in progress', 'ringing', 'answered'] as const) {
  it('honours the staff recording stop on a room-first call while ' + phase, () => withVoice(async fixture => {
    const { admin, h, hook, mode, sent } = fixture;
    const { start, guestNumber } = await prepareRoom(fixture, 'room', true);
    const placed = await start();
    expect(placed.skipped).toEqual([]);
    const call = placed.started[0]!;
    await h.engine?.settle();
    const dials = () => sent.filter(wire => wire.path === '/v2/calls');
    const stops = () => sent.filter(wire => wire.path.endsWith('/actions/record_stop')).map(wire => wire.path);
    const room = JSON.parse(dials()[0]!.body.toString()) as { to: string; client_state: string };
    const stop = () => admin.call('calls.recording.stop', { id: call.callId });
    const receive = async (id: string, ref: string, number: string, state: string) => {
      const res = await hook('call.answered', id, h.clock.now(), { to: number, client_state: state,
        call_control_id: ref, call_leg_id: 'leg-' + ref });
      expect(res.status, await res.text()).toBe(204);
    };
    if (phase === 'preparing') ok(await stop(), 'withdraw recording before the room is ready');
    const waiting = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    if (phase === 'dial in progress') mode.beforeGuestReply = () => { waiting.resolve(); return proceed.promise; };
    const joined = receive('room-ready', 'fake-control-1', room.to, room.client_state);
    if (phase === 'dial in progress') {
      await waiting.promise;
      try {
        const pending = await stop();
        expect(pending.ok, 'staff can only confirm when the intended guest recording is stopped').toBe(false);
      } finally { proceed.resolve(); }
    }
    await joined;
    expect(dials()).toHaveLength(2);
    const guest = JSON.parse(dials()[1]!.body.toString()) as { to: string; record?: string; client_state: string };
    expect(guest.to).toBe(guestNumber);
    if (phase === 'preparing') {
      expect(guest.record).toBeUndefined();
      expect(stops()).toEqual([]);
    } else {
      expect(guest.record).toBe('record-from-answer');
      if (phase === 'ringing') ok(await stop(), 'stop the ringing guest recording');
      await receive('guest-joined', 'fake-control-2', guestNumber, guest.client_state);
      if (phase === 'answered') ok(await stop(), 'stop the answered guest recording');
      await receive('guest-answer-reported-again', 'fake-control-2', guestNumber, guest.client_state);
      ok(await stop(), 'confirm the same recording stayed stopped');
      expect(stops()).toEqual(['/v2/calls/fake-control-2/actions/record_stop']);
    }
  }), 180_000);
}

it.each(['opening notice', 'starting capture', 'forwarded caller'] as const)('honours Stop recording for the inbound caller during %s', phase => withVoice(async fixture => {
  const { h, admin, number, sent, hook, recordingStart } = fixture;
  const office = '+12025550143';
  ok(await admin.call('phone-numbers.update', { id: number.id, recording: { record: true }, forwarding: { when: 'always', to: office } }), 'record the forwarded appointment call');
  const caller = { direction: 'incoming', from: OTHER, to: NUMBER, call_control_id: 'original-inbound', call_leg_id: 'original-inbound-leg' };
  const received = async (type: string, id: string, clientState?: string) => {
    const answer = await hook(type, id, h.clock.now(), { ...caller, ...(clientState ? { client_state: clientState, status: 'completed' } : {}) });
    expect(answer.status, await answer.text()).toBe(204);
  };
  const bodies = (name: string) => sent.filter(wire => wire.path.endsWith('/actions/' + name)).map(wire => JSON.parse(wire.body.toString()) as { to?: string; client_state?: string; channels?: string });
  await received('call.initiated', 'appointment-arrived');
  await received('call.answered', 'appointment-connected', bodies('answer')[0]!.client_state);
  const notice = bodies('speak')[0]!.client_state;
  expect(notice).toBeTruthy();
  const list = ok<{ calls: Call[] }>(await admin.call('calls.list', { direction: 'inbound' }), 'read the incoming call');
  expect(list.calls).toHaveLength(1);
  const stop = () => admin.call('calls.recording.stop', { id: list.calls[0]!.id });
  const waiting = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  if (phase === 'opening notice') ok(await stop(), 'withdraw before the recording notice completes');
  if (phase === 'starting capture') recordingStart.beforeReply = () => { waiting.resolve(); return proceed.promise; };
  const done = received('call.speak.ended', 'notice-finished', notice);
  if (phase === 'starting capture') {
    await waiting.promise;
    try { expect((await stop()).ok, 'the recorder start is still unconfirmed').toBe(false); }
    finally { proceed.resolve(); }
  }
  await done;
  if (phase === 'forwarded caller') ok(await stop(), 'stop the active recording after the office began ringing');
  await received('call.speak.ended', 'duplicate-notice-completion', notice);
  ok(await stop(), 'confirm the recording remains stopped');
  expect(bodies('transfer').map(body => body.to)).toEqual([office]);
  expect(bodies('record_start').map(body => body.channels)).toEqual(phase === 'opening notice' ? [] : ['dual']);
  const stops = sent.filter(wire => wire.path.endsWith('/actions/record_stop'));
  expect(stops.map(wire => wire.path)).toEqual(phase === 'opening notice' ? [] : ['/v2/calls/original-inbound/actions/record_stop']);
  if (phase === 'starting capture') expect(sent.indexOf(stops[0]!)).toBeLessThan(sent.findIndex(wire => wire.path.endsWith('/actions/transfer')));
}), 180_000);

it('plays the saved WAV for its reported length while retaining the independent staff stop time', () => withVoice(async fixture => {
  const { admin, h, hook, sent, wav } = fixture;
  const { start, guestNumber } = await prepareRoom(fixture, 'room', true);
  const firstCommand = sent.length;
  const { started } = await start();
  expect(started).toHaveLength(1);
  const callId = started[0]!.callId;
  await h.engine?.settle();
  const room = JSON.parse(sent[firstCommand]!.body.toString()) as { to: string; client_state: string };
  const event = async (type: string, key: string, body: Record<string, unknown>) => {
    const response = await hook(type, key, h.clock.now(), body);
    expect(response.status, await response.text()).toBe(204);
  };
  await event('call.answered', 'room-connected', { to: room.to, client_state: room.client_state,
    call_leg_id: 'playback-room-leg', call_control_id: 'fake-control-' + (firstCommand + 1) });
  const guest = JSON.parse(sent[firstCommand + 1]!.body.toString()) as { record: string; to: string; client_state: string };
  expect(guest).toMatchObject({ record: 'record-from-answer', to: guestNumber });
  const leg = { from: NUMBER, to: guestNumber, client_state: guest.client_state,
    call_leg_id: 'playback-guest-leg', call_control_id: 'fake-control-' + (firstCommand + 2) };
  await event('call.answered', 'person-answered', leg);
  const recordingStart = h.clock.now();
  await h.clock.advance(17_000);
  ok(await admin.call('calls.recording.stop', { id: callId }), 'stop recording part way through the conversation');
  await h.clock.advance(44_000);
  await event('call.hangup', 'longer-conversation-ended', { ...leg, hangup_cause: 'normal_clearing' });
  type Playback = { ready: boolean; durationSeconds: number; stoppedAtSecond: number; url: string };
  const playback = async () => ok<Playback>(await admin.call('calls.recording.get', { callId }), 'read playback for the original call');
  const pending = await playback();
  expect(pending.ready).toBe(false);
  expect(pending.stoppedAtSecond).toBeGreaterThan(5);
  expect(pending.durationSeconds).toBe(pending.stoppedAtSecond);

  const saved = { ...leg, channels: 'dual', recording_urls: { wav: 'https://recordings.example/library.wav' },
    recording_started_at: new Date(recordingStart).toISOString(), recording_ended_at: new Date(recordingStart + 5000).toISOString() };
  await event('call.recording.saved', 'five-second-file', saved);
  const filed = await playback();
  expect(filed).toMatchObject({ ready: true, durationSeconds: 5, stoppedAtSecond: pending.stoppedAtSecond });
  const audio = await h.fetch(filed.url, { method: 'GET', headers: {} });
  expect(audio.status).toBe(200);
  expect(Buffer.from(await audio.arrayBuffer())).toEqual(wav);
}), 180_000);

async function recordedForward(fixture: Awaited<ReturnType<typeof voiceFixture>>, phase: 'recording' | 'stopped', transcribe = false) {
  const { h, admin, number, hook, sent } = fixture;
  const contact = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Noor', phone: OTHER }), 'add the caller');
  ok(await admin.call('phone-numbers.update', { id: number.id, recording: { record: true, transcribe }, forwarding: { when: 'always', to: '+12025550183' } }), 'record the forwarded call');
  const leg = { call_control_id: 'recorded-customer', call_leg_id: 'recorded-customer-leg', direction: 'incoming', from: OTHER, to: NUMBER };
  const event = async (name: string, key: string, fields: Record<string, unknown> = {}) => {
    const reply = await hook(name, key, h.clock.now(), { ...leg, ...fields });
    expect(reply.status, await reply.text()).toBe(204);
  };
  const command = (action: string) => {
    const wire = sent.find(item => item.path === '/v2/calls/recorded-customer/actions/' + action);
    if (!wire) throw new Error('Missing simulated carrier command ' + action);
    return JSON.parse(wire.body.toString()) as { client_state?: string; target_leg_client_state?: string; channels?: string };
  };
  await event('call.initiated', 'incoming');
  await event('call.answered', 'caller-connected', { client_state: command('answer').client_state });
  await event('call.speak.ended', 'notice-played', { client_state: command('speak').client_state, status: 'completed' });
  const capture = command('record_start');
  expect(capture.channels).toBe('dual');
  const started = h.clock.now();
  await event('call.answered', 'office-connected', { call_control_id: 'recorded-office', call_leg_id: 'recorded-office-leg', client_state: command('transfer').target_leg_client_state, direction: 'outgoing', from: NUMBER, to: '+12025550183' });
  await event('call.bridged', 'forward-bridge-connected');
  if (phase === 'stopped') {
    const { calls } = ok<{ calls: Call[] }>(await admin.call('calls.list', { direction: 'inbound' }), 'find the recording to stop');
    await h.clock.advance(8000);
    ok(await admin.call('calls.recording.stop', { id: calls[0]!.id }), 'stop keeping the remainder of the conversation');
  }
  await h.clock.advance(transcribe && phase === 'stopped' ? 125_000 : 16_000);
  await event('call.hangup', 'caller-finished', { hangup_cause: 'normal_clearing' });
  type Listed = { id: string; contactId: string; conversationId: string; recording: { state: string } };
  const listed = async () => {
    const { calls } = ok<{ calls: Listed[] }>(await admin.call('calls.list', { direction: 'inbound' }), 'read the original Call');
    expect(calls).toHaveLength(1);
    return calls[0]!;
  };
  const call = await listed();
  expect(call).toMatchObject({ contactId: contact.id, recording: { state: phase } });
  const timeline = async () => {
    type Item = { id: string; call: { callId: string; recording: boolean; recordingState: string } | null };
    const { messages } = ok<{ messages: Item[] }>(await admin.call('conversations.messages.list', { conversationId: call.conversationId }), 'read the Contact’s phone timeline');
    return messages.filter(item => item.call?.callId === call.id);
  };
  const [entry] = await timeline();
  if (!entry) throw new Error('The recorded Call should already be in this Contact’s Conversation');
  const recording = () => admin.call('calls.recording.get', { callId: call.id });
  expect(ok(await recording(), 'check pending audio')).toMatchObject({ ready: false });
  const failure = (key: string) => event('call.recording.error', key, { client_state: capture.client_state, recording_id: 'failed-capture', channels: 'dual' });
  const recordingId = randomUUID();
  const saved = (seconds = 7) => event('call.recording.saved', 'saved-after-carrier-failure', { client_state: capture.client_state, channels: 'dual', recording_id: recordingId,
    recording_started_at: new Date(started).toISOString(), recording_ended_at: new Date(started + seconds * 1000).toISOString(),
    recording_urls: { mp3: 'https://recordings.example/message.mp3' } });
  return { listed, timeline, recording, call, entry, failure, saved, recordingId, recordingState: capture.client_state, leg };
}

it.each(['recording', 'stopped'] as const)('shows a carrier recording failure on the original Call and Conversation while %s, until its actual audio arrives', phase => withVoice(async fixture => {
  const { h, admin, content, getRecording } = fixture;
  const { listed, timeline, recording, call, entry, failure, saved } = await recordedForward(fixture, phase);
  await failure('carrier-could-not-record');
  await failure('carrier-could-not-record');
  await failure('carrier-reports-failure-again');
  const failedState = phase === 'stopped' ? 'stopped' : 'failed';
  expect(await listed()).toMatchObject({ id: call.id, recording: { state: failedState, unavailable: true } });
  expect(await timeline()).toMatchObject([{ id: entry.id, call: { recording: false, recordingState: failedState, recordingUnavailable: true } }]);
  const missing = await recording();
  expect(missing).toMatchObject({ ok: false, error: { code: 'not_found' } });
  if (!missing.ok) expect(missing.error.message).toMatch(/fail|unable|could not|couldn.t/i);
  expect(getRecording).not.toHaveBeenCalled();

  await saved();
  await failure('stale-error-after-ready-file');
  const ready = ok<{ ready: boolean; url: string; durationSeconds: number }>(await recording(), 'listen to the file recovered for this Call');
  expect(ready).toMatchObject({ ready: true, durationSeconds: 7 });
  const audio = await h.fetch(ready.url, { method: 'GET', headers: {} });
  expect(audio.status).toBe(200);
  expect(Buffer.from(await audio.arrayBuffer())).toEqual(content);
  expect(await timeline()).toMatchObject([{ id: entry.id, call: { recording: true, recordingState: phase === 'stopped' ? 'stopped' : 'kept' } }]);
  expect((await timeline())[0]?.call).not.toHaveProperty('recordingUnavailable');
  expect(getRecording).toHaveBeenCalledTimes(1);
  if (phase === 'recording') {
    ok(await admin.call('retention.set', { kind: 'recordings', keep: 30 }), 'set the ordinary one-month retention');
    await h.clock.advance(32 * 86_400_000);
    await h.engine?.settle();
    expect(await listed()).toMatchObject({ id: call.id, recording: { state: 'expired' } });
    await failure('carrier-error-after-retention');
    await saved();
    expect(getRecording).toHaveBeenCalledTimes(1);
    expect(await listed()).toMatchObject({ id: call.id, recording: { state: 'expired' } });
    expect(await recording()).toMatchObject({ ok: false, error: { code: 'not_found' } });
  }
}), 180_000);

it('keeps a historically nonconsenting Call and its Conversation without audio after late carrier callbacks', () => withVoice(async fixture => {
  const { h } = fixture;
  const { listed, timeline, recording, call, entry, failure, saved } = await recordedForward(fixture, 'recording');
  const place = h.world.subAccount('Acme');
  const restored = await h.pools.migrator.query(
    `WITH original AS (
       UPDATE phone.objects SET data = jsonb_set(data, '{recording,state}', '"not-consented"')
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = 'call' RETURNING id
     ) UPDATE messages SET call = call || '{"recording":false,"recordingState":"not-consented"}'::jsonb
        WHERE sub_account_id = $1 AND account_id = $2 AND id = $4 AND call->>'callId' = (SELECT id::text FROM original)`,
    [place.id, place.accountId, call.id, entry.id],
  );
  expect(restored.rowCount).toBe(1);
  await failure('old-call-error');
  await saved();
  expect(fixture.getRecording).not.toHaveBeenCalled();
  expect(await listed()).toMatchObject({ id: call.id, recording: { state: 'not-consented' } });
  expect(await timeline()).toMatchObject([{ id: entry.id, call: { recording: false, recordingState: 'not-consented' } }]);
  expect(await recording()).toMatchObject({ ok: false, error: { code: 'not_found' } });
  const files = await h.pools.migrator.query('SELECT id FROM owned_files WHERE sub_account_id=$1 AND account_id=$2 AND owner_id=$3', [place.id, place.accountId, call.id]);
  expect(files.rows).toHaveLength(0);
}), 180_000);

it('explains an unavailable stopped recording in the Conversation and expires the failure when no audio ever arrives', () => withVoice(async fixture => {
  const { h, admin } = fixture;
  const { listed, timeline, recording, call, entry, failure } = await recordedForward(fixture, 'stopped');
  await failure('unrecovered-stop');
  const browser = await h.browser();
  const page = await browser.page({ as: 'Acme Admin', subAccount: 'Acme' });
  try {
    await page.goto(browser.path('Acme', 'conversations/' + call.conversationId));
    const bubble = page.getByTestId('call-entry');
    await bubble.getByText("This recording couldn't be saved.", { exact: true }).waitFor();
    expect(await bubble.locator('audio').count()).toBe(0);
  } finally { await page.close(); }
  ok(await admin.call('retention.set', { kind: 'recordings', keep: 30 }), 'age out unfiled recordings after a month');
  await h.clock.advance(32 * 86_400_000);
  await h.engine?.settle();
  const rows = await timeline();
  expect(rows).toMatchObject([{ id: entry.id, call: { recording: false, recordingState: 'expired' } }]);
  expect(rows[0]?.call).not.toHaveProperty('recordingUnavailable');
  const ended = await listed();
  expect(ended.recording).toMatchObject({ state: 'expired' });
  expect(ended.recording).not.toHaveProperty('unavailable');
  expect(await recording()).toMatchObject({ ok: false, error: { code: 'not_found' } });
}), 180_000);

it('waits for the Call on a bound native leg before fetching its audio on redelivery', () => withVoice(async fixture => {
  const { h, hook, store, getRecording, content } = fixture;
  const { line } = await store.byNumber(NUMBER, APP);
  if (!line) throw new Error('Expected the connected synthetic line');
  const controlId = 'recorded-customer';
  const legId = 'recorded-customer-leg';
  expect(await store.bindLeg(line, legId, 'telnyx:' + controlId, null, null)).toBe(true);
  const occurred = h.clock.now();
  const fields = { from: OTHER, to: NUMBER, direction: 'incoming', call_control_id: controlId, call_leg_id: legId,
    channels: 'dual', recording_urls: { mp3: 'https://recordings.example/message.mp3' },
    recording_started_at: new Date(occurred - 1000).toISOString(), recording_ended_at: new Date(occurred).toISOString() };
  const deliver = () => hook('call.recording.saved', 'arrived-before-call', occurred, fields);
  const pending = await deliver();
  expect(pending.status).toBe(503);
  expect(getRecording).not.toHaveBeenCalled();

  const { call, recording } = await recordedForward(fixture, 'recording');
  expect((await store.byLeg(APP, legId))?.callId).toBe(call.id);
  const delivered = await deliver();
  expect(delivered.status, await delivered.text()).toBe(204);
  expect(getRecording).toHaveBeenCalledTimes(1);
  const ready = ok<{ ready: boolean; url: string }>(await recording(), 'open the redelivered recording');
  expect(ready.ready).toBe(true);
  const audio = await h.fetch(ready.url, { method: 'GET', headers: {} });
  expect(Buffer.from(await audio.arrayBuffer())).toEqual(content);
}), 180_000);

type NativeVoice = Awaited<ReturnType<typeof voiceFixture>>;
type PublishedTranscript = { status: string; reason: string | null; segments: { speaker: string; userId: string | null; text: string }[]; summary: string | null };
const finalTranscriptEvent = 'call.recording.transcription.saved';

async function transcriptUsage({ h }: NativeVoice) {
  await h.clock.advance(1);
  const owner = rest(h, 'Owner of Harbor', null);
  return ok<{ usage: { ownProvider: boolean; outcome: string; units: number; charge: { amountMicros: number } | null }[] }>(
    await owner.call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, item: 'voice.transcript' }), 'read actual transcript usage',
  ).usage;
}

async function transcriptReceipts({ h }: NativeVoice, callId: string) {
  const place = h.world.subAccount('Acme');
  const result = await h.pools.admin.query<{ data: { key: string; item: string; quantity: number; ownAccount?: true } }>(
    "SELECT data FROM outbox_events WHERE account_id=$1 AND sub_account_id=$2 AND kind='business' AND event_type='usage.recorded' AND data->>'key'=$3",
    [place.accountId, place.id, 'phone:transcript:' + callId],
  );
  return result.rows.map(row => row.data);
}

async function expectOneOwnReceipt(fixture: NativeVoice, callId: string) {
  expect(await transcriptReceipts(fixture, callId)).toMatchObject([{ item: 'voice.transcript', ownAccount: true, quantity: 1 }]);
  await expect.poll(() => transcriptUsage(fixture), { timeout: 10_000 }).toMatchObject([
    { ownProvider: true, outcome: 'own_key', units: 1, charge: { amountMicros: 0 } },
  ]);
}

function readNativeTranscript(fixture: NativeVoice, callId: string) {
  return fixture.admin.call('calls.transcript.get', { callId }).then(value => ok<PublishedTranscript>(value, 'read the retained transcript'));
}

async function actualTranscriptOnTimeline(fixture: NativeVoice, call: { id: string; contactId: string; conversationId: string }, words: string) {
  const messages = ok<{ messages: { id: string; call?: { callId: string; transcript?: string | null } | null }[] }>(
    await fixture.admin.call('conversations.messages.list', { conversationId: call.conversationId }), 'read the call in its conversation',
  ).messages.filter(row => row.call?.callId === call.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]?.call?.transcript).toBe(words);
  const { entries } = ok<{ entries: { refId: string; type: string; summary: string }[] }>(
    await fixture.admin.call('records.timeline.list', { recordId: call.contactId, types: ['call'] }), 'read the contact timeline',
  );
  expect(entries.filter(entry => entry.refId === messages[0]?.id && entry.summary.trim())).toHaveLength(1);
}

it.each(['recording', 'stopped'] as const)('publishes completed Telnyx words from the retained %s call once without attributing mixed speech to a person', phase => withVoice(async fixture => {
  const { h, hook, sent } = fixture;
  const { saved, call, leg, recordingId, recordingState } = await recordedForward(fixture, phase, true);
  const capture = sent.find(wire => wire.path.endsWith('/actions/record_start'))!;
  expect.soft(JSON.parse(capture.body.toString())).toMatchObject({ transcription: true });
  const words = 'Please move our delivery to Friday. Friday works.';
  const result = { ...leg, client_state: recordingState, recording_id: recordingId, recording_transcription_id: randomUUID(), status: 'completed', transcription_text: words };
  const snapshot = () => readNativeTranscript(fixture, call.id);
  const empty = async () => {
    const read = await snapshot();
    expect.soft(read.status, 'duration, audio, and an unrelated recording cannot publish a transcript').not.toBe('ready');
    expect.soft(read.segments).toEqual([]);
    expect.soft(read.summary).toBeNull();
    expect.soft(await transcriptReceipts(fixture, call.id)).toHaveLength(0);
    expect.soft(await transcriptUsage(fixture)).toHaveLength(0);
  };
  await empty();
  await saved();
  await hook(finalTranscriptEvent, randomUUID(), h.clock.now(), { ...result, recording_id: randomUUID() });
  await empty();
  const firstDelivery = randomUUID();
  for (const delivery of [firstDelivery, firstDelivery, randomUUID()]) {
    const response = await hook(finalTranscriptEvent, delivery, h.clock.now(), result);
    expect(response.status, await response.text()).toBe(204);
  }
  const transcript = await snapshot();
  expect(transcript).toMatchObject({ status: 'ready', segments: [{ speaker: 'other', userId: null, text: words }] });
  expect(transcript.summary).toMatch(/delivery|Friday/i);
  await actualTranscriptOnTimeline(fixture, call, words);
  await expectOneOwnReceipt(fixture, call.id);
}), 180_000);

it('ignores late Telnyx words after the business expires the retained audio', () => withVoice(async fixture => {
  const { h, admin, hook } = fixture;
  const { saved, call, leg, recordingId, recordingState } = await recordedForward(fixture, 'recording', true);
  await saved();
  ok(await admin.call('retention.set', { kind: 'recordings', keep: 30 }), 'choose 30-day retention');
  await h.clock.advance(32 * 86_400_000);
  await h.engine?.settle();
  expect(await admin.call('calls.recording.get', { callId: call.id })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  await hook(finalTranscriptEvent, randomUUID(), h.clock.now(), { ...leg, client_state: recordingState, recording_id: recordingId, recording_transcription_id: randomUUID(), status: 'completed', transcription_text: 'Words after retention.' });
  const result = await admin.call('calls.transcript.get', { callId: call.id });
  if (result.ok) expect(result.data).toMatchObject({ segments: [], summary: null });
  else expect(result.error.code).toBe('not_found');
  expect(await transcriptReceipts(fixture, call.id)).toHaveLength(0);
  expect(await transcriptUsage(fixture)).toHaveLength(0);
}), 180_000);

it.each(['not requested', 'continued after stop'] as const)('publishes no Telnyx transcript or usage when the speech was %s', reason => withVoice(async fixture => {
  const stopped = reason === 'continued after stop';
  const { h, admin, hook, sent } = fixture;
  const { saved, call, leg, recordingId, recordingState } = await recordedForward(fixture, stopped ? 'stopped' : 'recording', stopped);
  const capture = sent.find(wire => wire.path.endsWith('/actions/record_start'))!;
  if (!stopped) expect(JSON.parse(capture.body.toString())).not.toMatchObject({ transcription: true });
  await saved(stopped ? 20 : 7);
  await hook(finalTranscriptEvent, randomUUID(), h.clock.now(), { ...leg, client_state: recordingState, recording_id: recordingId, recording_transcription_id: randomUUID(), status: 'completed', transcription_text: 'This must never appear in the customer record.' });
  const read = await admin.call('calls.transcript.get', { callId: call.id });
  if (read.ok) expect(read.data).toMatchObject({ segments: [], summary: null });
  else expect(read.error.code).toBe('not_found');
  const { messages } = ok<{ messages: { call?: { callId: string; transcript?: string | null } | null }[] }>(
    await admin.call('conversations.messages.list', { conversationId: call.conversationId }), 'read the existing call message',
  );
  expect(messages.find(row => row.call?.callId === call.id)?.call?.transcript).toBeFalsy();
  expect(await transcriptReceipts(fixture, call.id)).toHaveLength(0);
  expect(await transcriptUsage(fixture)).toHaveLength(0);
}), 180_000);

it('publishes an opted-in Telnyx voicemail on the caller timeline when the final words arrive before its recording', () => withVoice(async fixture => {
  const { h, admin, number, hook, sent } = fixture;
  const contact = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Elena', phone: OTHER }), 'add the voicemail caller');
  ok(await admin.call('phone-numbers.update', { id: number.id, recording: { record: false, transcribe: true }, routing: { ring: { kind: 'voicemail' } } }), 'enable voicemail transcription on the imported number');
  const leg = { direction: 'incoming', from: OTHER, to: NUMBER, call_leg_id: 'elena-voicemail-leg', call_control_id: 'elena-voicemail-control' };
  const receive = async (name: string, fields: Record<string, unknown> = {}) => {
    const response = await hook(name, randomUUID(), h.clock.now(), { ...leg, ...fields });
    expect(response.status, await response.text()).toBe(204);
  };
  const latest = () => JSON.parse(sent.at(-1)!.body.toString()) as { client_state: string; payload?: string; transcription?: boolean };
  const captures = () => sent.filter(wire => wire.path.endsWith('/actions/record_start'));
  await receive('call.initiated');
  await receive('call.answered', { client_state: latest().client_state });
  expect(latest().payload).toMatch(/recorded.*(?:message|tone)/i);
  const notice = latest().client_state;
  await receive('call.speak.ended', { client_state: notice, status: 'cancelled' });
  expect(captures()).toHaveLength(0);
  await receive('call.speak.ended', { client_state: notice, status: 'completed' });
  expect(captures()).toHaveLength(1);
  const recording = latest();
  expect.soft(recording.transcription).toBe(true);
  const call = ok<{ calls: { id: string; conversationId: string; contactId: string }[] }>(
    await admin.call('calls.list', { direction: 'inbound' }), 'read the caller before the voicemail is filed',
  ).calls.find(row => row.contactId === contact.id)!;
  expect(call).toBeDefined();
  const recordingId = randomUUID();
  const delivery = randomUUID();
  const words = 'Please call me about the courtyard reservation.';
  const report = { ...leg, client_state: recording.client_state, recording_id: recordingId, recording_transcription_id: randomUUID(), status: 'completed', transcription_text: words };
  const early = await hook(finalTranscriptEvent, delivery, h.clock.now(), report);
  expect([204, 503]).toContain(early.status);
  const before = await readNativeTranscript(fixture, call.id);
  expect(before.status).not.toBe('ready');
  expect(before.segments).toEqual([]);
  expect(await transcriptReceipts(fixture, call.id)).toHaveLength(0);
  expect(await transcriptUsage(fixture)).toHaveLength(0);
  const start = h.clock.now();
  await h.clock.advance(8000);
  await receive('call.recording.saved', {
    client_state: recording.client_state, recording_id: recordingId, channels: 'single', recording_urls: { mp3: 'https://recordings.example/message.mp3' },
    recording_started_at: new Date(start).toISOString(), recording_ended_at: new Date(h.clock.now()).toISOString(),
  });
  if (early.status === 503) {
    const recovered = await hook(finalTranscriptEvent, delivery, h.clock.now(), report);
    expect(recovered.status, await recovered.text()).toBe(204);
  }
  const final = await readNativeTranscript(fixture, call.id);
  expect(final).toMatchObject({ status: 'ready', segments: [{ speaker: 'contact', userId: null, text: words }] });
  expect(final.summary).toMatch(/courtyard|reservation/i);
  const finished = ok<{ calls: { id: string; conversationId: string; contactId: string }[] }>(
    await admin.call('calls.list', { direction: 'inbound' }), 'read the filed voicemail',
  ).calls.find(row => row.id === call.id)!;
  await actualTranscriptOnTimeline(fixture, finished, words);
  const replay = await hook(finalTranscriptEvent, randomUUID(), h.clock.now(), report);
  expect(replay.status).toBe(204);
  await expectOneOwnReceipt(fixture, call.id);
}), 180_000);


it('charges nothing when the completed native transcription contains no speech', () => withVoice(async fixture => {
  const { h, hook } = fixture;
  const { saved, call, leg, recordingId, recordingState } = await recordedForward(fixture, 'recording', true);
  await saved();
  const report = { ...leg, client_state: recordingState, recording_id: recordingId, recording_transcription_id: randomUUID(), status: 'completed', transcription_text: '  ' };
  for (let delivery = 0; delivery < 2; delivery++) {
    const response = await hook(finalTranscriptEvent, randomUUID(), h.clock.now(), report);
    expect(response.status).toBe(204);
  }
  const final = await readNativeTranscript(fixture, call.id);
  expect(final.status).toBe('skipped');
  expect(final.reason).toMatch(/no (?:speech|words)/i);
  expect(final.segments).toEqual([]);
  expect(final.summary).toBeNull();
  expect(await transcriptReceipts(fixture, call.id)).toHaveLength(0);
  expect(await transcriptUsage(fixture)).toHaveLength(0);
}), 180_000);

it('displays historical native Calls according to their retained words without rewriting them or changing usage', () => withVoice(async fixture => {
  const { h } = fixture;
  const { call, listed } = await recordedForward(fixture, 'recording', true);
  const place = h.world.subAccount('Acme');
  const scope = [place.id, place.accountId, call.id];
  const usage = await transcriptUsage(fixture);
  const original = await h.pools.migrator.query<{ seconds: number }>(
    "SELECT (data->>'durationSeconds')::int AS seconds FROM phone.objects WHERE sub_account_id=$1 AND account_id=$2 AND id=$3 AND kind='call'", scope,
  );
  expect(original.rows[0]!.seconds).toBeGreaterThan(0);
  for (const text of ['', 'The blue package arrived yesterday.']) {
    const segments = text ? [{ speaker: 'other', userId: null, text, atSecond: 4 }] : [];
    const historic = { transcription: { state: 'ready', reason: null }, segments, summary: text || 'A 1-minute inbound call.' };
    const restored = await h.pools.migrator.query(
      "UPDATE phone.objects SET data = (data - 'nativeTranscript') || $4::jsonb WHERE sub_account_id=$1 AND account_id=$2 AND id=$3 AND kind='call' RETURNING data",
      [...scope, JSON.stringify(historic)],
    );
    expect(restored.rowCount).toBe(1);
    const status = text ? 'ready' : 'skipped';
    expect(await readNativeTranscript(fixture, call.id)).toMatchObject({ status, segments, summary: text || null });
    expect(await listed()).toMatchObject({ id: call.id, transcription: { state: status }, durationSeconds: original.rows[0]!.seconds });
    const afterReads = await h.pools.migrator.query(
      "SELECT data FROM phone.objects WHERE sub_account_id=$1 AND account_id=$2 AND id=$3 AND kind='call'", scope,
    );
    expect(afterReads.rows).toEqual(restored.rows);
    expect(await transcriptUsage(fixture)).toEqual(usage);
  }
}), 180_000);
