// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTelnyx, telnyxSigned } from '@mados/api/telnyx';
import type { AwsTransport } from '@mados/email';
import type { SendRequest } from '@mados/engine';
import { createPlatform } from '@mados/platform-module';
import { findProviderConnection } from '@mados/db';
import { telnyxEventKey, telnyxEventRoute } from '@mados/api/telnyx-events';
import { telnyxTextRoute } from '@mados/api/telnyx-messaging';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { startHarnessDispatcher } from '../src/dispatch.ts';
import { contact, ok, rest } from './attack-phone.ts';
import { check, ledger } from './attack-consent.ts';

type WireCall = Parameters<AwsTransport>[0];
type Answer = Awaited<ReturnType<AwsTransport>>;
const NOW = Date.UTC(2026, 10, 24, 1);
const FROM = '+12025550141';
const TO = '+12025550147';
const PROFILE = '1a2b159c-49b4-43ea-a8bb-c612aa37e3da';
const ORG = 'ddcbd0b0-b120-449d-9d13-85fc21d003ec';
const BASE = 'https://cell.example';
const KEYS = generateKeyPairSync('ed25519');
const PUB = KEYS.publicKey.export({ format: 'jwk' }).x!;
const PUBLIC = Buffer.from(PUB, 'base64url').toString('base64');
const credentials = { apiKey: 'sample-owned-carrier', publicKey: PUBLIC };
const answered = (status: number, data: unknown, headers: Record<string, string> = {}): Answer => ({ kind: 'answered', answer: { status, headers, body: JSON.stringify(data) } });
const textMessage: SendRequest = { ref: '2f93eb7a-b010-4636-acae-ec90f02b245e', channel: 'sms', purpose: 'informational', from: FROM, to: TO, body: 'Your appointment is at 10.', account: '8394d964-19d4-4bc0-942d-f0504036cceb' };
const write = () => ({ mayWrite: () => true, timeoutMs: 2_500 });

function fake(answer: (wire: WireCall) => Answer) {
  const requests: WireCall[] = [];
  const posted: WireCall[] = [];
  const putMedia = vi.fn<(contentType: string, bytes: Buffer) => Promise<string>>(() => Promise.resolve('sample-file'));
  const transport: AwsTransport = wire => {
    requests.push(wire);
    if (wire.mayWrite && !wire.mayWrite()) return Promise.resolve({ kind: 'not_written' });
    if (wire.method === 'POST') posted.push(wire);
    return Promise.resolve(answer(wire));
  };
  const adapter = createTelnyx({ hookBase: BASE, eventKey: Buffer.alloc(32, 4), putMedia, transport });
  return { ...adapter, requests, posted, putMedia };
}

const owned = (number: string, status = 'active') => ({ phone_number: number, status });
const messaging = (number: string, profile: string | null, sms = true, mms = true, organization = ORG) => ({
  phone_number: number, messaging_profile_id: profile, organization_id: organization,
  features: { sms: { domestic_two_way: sms }, mms: { international_outbound: mms } },
});

it('lists both inventory pages and imports only active owned numbers with a messaging profile and matching capabilities', async () => {
  const second = '+12025550143';
  const inactive = '+12025550144';
  const noProfile = '+12025550145';
  const missing = '+12025550146';
  const inventory = [[owned(FROM), owned(inactive, 'porting'), owned(noProfile)], [owned(second), owned(missing)]];
  const configs = [[messaging(FROM, PROFILE), messaging(inactive, PROFILE)], [messaging(noProfile, null), messaging(second, PROFILE, true, false)]];
  const carrier = fake(wire => {
    const url = new URL(wire.path, 'https://' + wire.host);
    expect(wire.host).toBe('api.telnyx.com');
    expect(wire.method).toBe('GET');
    expect(wire.headers['authorization']).toBe('Bearer ' + credentials.apiKey);
    expect(wire.body.length).toBe(0);
    const page = Number(url.searchParams.get('page[number]'));
    expect(page).toBeGreaterThanOrEqual(1);
    expect(page).toBeLessThanOrEqual(2);
    const lists = url.pathname === '/v2/phone_numbers/messaging' ? configs : inventory;
    expect(['/v2/phone_numbers', '/v2/phone_numbers/messaging']).toContain(url.pathname);
    return answered(200, { data: lists[page - 1], meta: { total_pages: 2 } });
  });
  const result = await carrier.verify(credentials);
  expect(result).toMatchObject({ ok: true, numbers: [FROM, second], lines: [
    { number: FROM, abilities: ['sms', 'mms'], messagingProfileId: PROFILE },
    { number: second, abilities: ['sms'], messagingProfileId: PROFILE },
  ], events: { provider: 'telnyx', account: ORG } });
  expect(carrier.requests).toHaveLength(4);
  expect(carrier.posted).toEqual([]);
});

it('returns no inventory from an incomplete second page', async () => {
  const carrier = fake(wire => {
    const url = new URL(wire.path, 'https://' + wire.host);
    if (url.searchParams.get('page[number]') === '2') return answered(503, {});
    const data = url.pathname.endsWith('/messaging') ? [messaging(FROM, PROFILE)] : [owned(FROM)];
    return answered(200, { data, meta: { total_pages: 2 } });
  });
  expect(await carrier.verify(credentials)).toMatchObject({ ok: false });
  expect(carrier.posted).toEqual([]);
});

it.each(['sms', 'mms'] as const)('sends a %s once through the owned profile with the delivery webhook', async type => {
  const carrier = fake(() => answered(200, { data: { id: 'message-accepted' } }));
  const bytes = Buffer.from([3, 19, 0, 255]);
  const media = [{ fileName: 'sample.png', contentType: 'image/png', contentBase64: bytes.toString('base64') }];
  expect(await carrier.sendText({ ...textMessage, ...(type === 'mms' ? { media } : {}) }, write(), credentials.apiKey, PROFILE)).toEqual({ status: 'sent', providerId: 'message-accepted' });
  expect(carrier.posted).toHaveLength(1);
  const wire = carrier.posted[0]!;
  expect([wire.host, wire.path, wire.method]).toEqual(['api.telnyx.com', '/v2/messages', 'POST']);
  expect(wire.headers['authorization']).toBe('Bearer ' + credentials.apiKey);
  expect(JSON.parse(wire.body.toString())).toMatchObject({ from: FROM, to: TO, text: textMessage.body, type: type.toUpperCase(), messaging_profile_id: PROFILE, use_profile_webhooks: false });
  const callback = new URL((JSON.parse(wire.body.toString()) as { webhook_url: string }).webhook_url);
  expect(callback.origin + callback.pathname).toBe(BASE + '/telnyx/events');
  expect(callback.searchParams.get('ref')).toBe(textMessage.ref);
  expect(callback.searchParams.get('proof')).toBeTruthy();
  if (type === 'mms') {
    expect(carrier.putMedia).toHaveBeenCalledWith('image/png', bytes);
    expect(JSON.parse(wire.body.toString())).toMatchObject({ media_urls: [BASE + '/telnyx/media/sample-file'] });
  } else {
    expect(carrier.putMedia).not.toHaveBeenCalled();
    expect(JSON.parse(wire.body.toString())).not.toHaveProperty('media_urls');
  }
});

it('respects a lost write lease and the provider’s distinct refusal, throttled and uncertain answers', async () => {
  const denied = fake(() => answered(200, { data: { id: 'unreachable' } }));
  expect(await denied.sendText(textMessage, { ...write(), mayWrite: () => false }, credentials.apiKey, PROFILE)).toEqual({ status: 'not_written' });
  expect(denied.posted).toEqual([]);
  const examples = [
    [answered(422, {}), { status: 'refused' }], [answered(429, {}, { 'retry-after': '9' }), { status: 'throttled', retryAfterSeconds: 9 }],
    [answered(500, {}), { status: 'uncertain' }], [answered(202, { data: {} }), { status: 'uncertain' }],
  ] as const;
  for (const [reply, expected] of examples) {
    const carrier = fake(() => reply);
    expect(await carrier.sendText(textMessage, write(), credentials.apiKey, PROFILE)).toMatchObject(expected);
    expect(carrier.posted).toHaveLength(1);
  }
});

it('reads a signed webhook over its exact bytes inside the provider’s timestamp window', () => {
  const raw = Buffer.from(JSON.stringify({ data: { event_type: 'message.finalized', id: 'local-event' } }, null, 2));
  const time = String(NOW / 1_000);
  const signature = sign(null, Buffer.concat([Buffer.from(time + '|'), raw]), KEYS.privateKey).toString('base64');
  const headers = new Headers({ 'telnyx-timestamp': time, 'telnyx-signature-ed25519': signature });
  expect(telnyxSigned(raw, headers, PUBLIC, NOW)).toBe(true);
  expect(telnyxSigned(raw, headers, PUBLIC, NOW + 301_000)).toBe(false);
});

function nativeHook(h: Harness, adapter: ReturnType<typeof createTelnyx>) {
  const received = vi.fn((url: URL, limit: number) => Promise.resolve(
    url.href === 'https://media.example/appointment.txt' && limit > 4 ? { contentType: 'text/plain', bytes: Buffer.from('Friday') } : null,
  ));
  const route = telnyxEventRoute({
    findConnection: (provider, ref) => findProviderConnection(h.pools.app, provider, ref),
    keyFor: telnyxEventKey(h.db), receiptRef: adapter.receiptRef, getMedia: received, now: () => h.clock.now(),
    deliver: (path, body) => h.fetch(`https://${h.world.brand('Harbor Digital').host}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
  });
  const post = (eventType: string, id: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify({ data: { id, event_type: eventType, occurred_at: new Date(h.clock.now()).toISOString(), payload } });
    const t = String(Math.floor(h.clock.now() / 1000));
    const signature = sign(null, Buffer.from(t + '|' + raw), KEYS.privateKey).toString('base64');
    return route(new Request(BASE + '/telnyx/events', { method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'telnyx-timestamp': t, 'telnyx-signature-ed25519': signature },
    }));
  };
  return { post, received };
}

it('dispatches a real message on its own healthy number and holds an uncertain send without trying the shared carrier', async () => {
  let uncertain = false;
  let inventory = { number: FROM, organization: ORG, profile: PROFILE };
  const carrier = fake(wire => {
    if (wire.method === 'GET') {
      const data = wire.path.includes('/messaging?') ? [messaging(inventory.number, inventory.profile, true, true, inventory.organization)] : [owned(inventory.number)];
      return answered(200, { data, meta: { total_pages: 1 } });
    }
    return uncertain ? { kind: 'uncertain' } : answered(200, { data: { id: 'accepted-own-text' } });
  });
  const h = await boot({ engine: true, dispatch: false, tools: deps => {
    const phoneTools = createPlatform({ pools: deps.pools, db: deps.db, now: deps.now,
      sendEmail: () => Promise.resolve(), ownProviders: { verify: (_kind, _provider, keys) => carrier.verify(keys) },
    }).tools.filter(tool => tool.name.startsWith('own-providers.'));
    return [...defaultTools(deps).filter(tool => !tool.name.startsWith('own-providers.')), ...phoneTools];
  } });
  try {
    const admin = rest(h, 'Acme Admin');
    const connected = ok<{ id: string }>(await admin.call('own-providers.connect', {
      kind: 'phone', provider: 'telnyx', keys: credentials, accepted: { wordingVersion: 'own-phone-carrier-v1' },
    }), 'connect the synthetic Telnyx profile');
    const accounts = ok<{ channelAccounts: { id: string; address: string | null }[] }>(await admin.call('channel-accounts.list', {}), 'read the imported numbers');
    const channelAccountId = accounts.channelAccounts.find(a => a.address === FROM)?.id;
    if (!channelAccountId) throw new Error('the imported number has no Channel account');
    const recipient = await contact(h, TO);
    const send = (body: string) => admin.call('conversations.send', { contactId: recipient, channel: 'sms', channelAccountId, body });
    const outgoing = ok<{ id: string; status: string }>(await send('Your appointment is on Friday.'), 'queue a text on the connected number');
    expect(outgoing.status).toBe('queued');
    const sharedSend = vi.fn(() => Promise.resolve({ status: 'sent' as const, providerId: 'shared-text' }));
    const sharedLookup = vi.fn(() => Promise.resolve(null));
    const port = telnyxTextRoute(h.pools.migrator, h.db, carrier, () => ({ send: sharedSend, lookup: sharedLookup }));
    const tenant = h.world.subAccount('Acme').id;
    expect((await port.send({ ...textMessage, ref: outgoing.id, subAccountId: h.world.subAccount('Birch').id }, write())).status).toBe('refused');
    expect((await port.send({ ...textMessage, ref: outgoing.id, subAccountId: tenant, from: '+12025550160' }, write())).status).toBe('refused');
    expect(carrier.posted).toEqual([]);
    const errors: unknown[] = [];
    const worker = startHarnessDispatcher({
      system: h.pools.migrator, database: h.db, registry: h.registry,
      permissions: h.workerParts.permissions, operations: h.workerParts.operations, fakes: h.fakes,
      now: () => h.clock.now(), providers: { sms: port, mms: port },
      ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
      onError: (_source, error) => errors.push(error),
    });
    try {
      await worker.settle();
      expect(carrier.posted).toHaveLength(1);
      expect(JSON.parse(carrier.posted[0]!.body.toString())).toMatchObject({ from: FROM, to: TO, messaging_profile_id: PROFILE });
      expect(await port.lookup(outgoing.id)).toEqual({ providerId: 'accepted-own-text' });
      uncertain = true;
      const waiting = ok<{ id: string }>(await send('Your appointment confirmation is ready.'), 'queue a second text');
      await worker.settle();
      expect(carrier.posted).toHaveLength(2);
      await worker.move(10 * 60_000);
      await worker.settle();
      expect(await port.lookup(waiting.id)).toEqual({ unknown: true });
      expect(carrier.posted).toHaveLength(2);
      expect(worker.dispatcher.stats.unknown).toBe(1);
      expect(worker.dispatcher.stats.resent).toBe(0);
      expect(errors).toEqual([]);
      expect(sharedSend).not.toHaveBeenCalled();
      expect(sharedLookup).not.toHaveBeenCalled();
      const hook = nativeHook(h, carrier);
      const callback = (JSON.parse(carrier.posted[1]!.body.toString()) as { webhook_url: string }).webhook_url;
      const report = { id: 'recovered-telnyx-message', organization_id: ORG, messaging_profile_id: PROFILE,
        direction: 'outbound', type: 'SMS', from: { phone_number: FROM }, to: [{ phone_number: TO, status: 'delivered' }], webhook_url: callback };
      expect((await hook.post('message.finalized', 'delivery-1', report)).status).toBe(204);
      expect((await hook.post('message.finalized', 'delivery-1', report)).status).toBe(204);
      const receipt = await h.pools.admin.query<{ status: string; provider_id: string }>('SELECT status, provider_id FROM messages WHERE id = $1', [waiting.id]);
      expect(receipt.rows).toEqual([{ status: 'delivered', provider_id: report.id }]);
      expect(await port.lookup(waiting.id)).toEqual({ providerId: report.id });
      expect(carrier.posted).toHaveLength(2);
      const incoming = { id: 'incoming-telnyx-message', organization_id: ORG, messaging_profile_id: PROFILE,
        direction: 'inbound', type: 'MMS', from: { phone_number: TO }, to: [{ phone_number: FROM }], text: 'I can come on Friday.',
        media: [{ url: 'https://media.example/appointment.txt', content_type: 'text/plain' }] };
      expect((await hook.post('message.received', 'incoming-1', incoming)).status).toBe(204);
      expect((await hook.post('message.received', 'incoming-1', incoming)).status).toBe(204);
      expect(hook.received).toHaveBeenCalled();
      const seen = await h.pools.admin.query<{ contact_id: string; channel_account_id: string; body: string; attachments: number }>(
        `SELECT m.contact_id, m.channel_account_id, m.body, (SELECT count(*)::int FROM message_attachments a WHERE a.message_id = m.id) AS attachments
           FROM messages m WHERE m.external_id = $1 AND m.direction = 'inbound'`, [incoming.id],
      );
      expect(seen.rows).toEqual([{ contact_id: recipient, channel_account_id: channelAccountId, body: incoming.text, attachments: 1 }]);
    } finally { await worker.stop(); }
    inventory = { number: '+12025550151', organization: '45e2754d-5285-4927-b667-55b39d9244a5', profile: '794d912f-3b25-4faa-b1ad-dd97703bc729' };
    const replacement = ok<{ id: string; numbers: string[] }>(await admin.call('own-providers.connect', {
      kind: 'phone', provider: 'telnyx', keys: { ...credentials, apiKey: 'sample-replacement' }, accepted: { wordingVersion: 'own-phone-carrier-v1' },
    }), 'switch to a second synthetic Telnyx organization');
    expect(replacement).toMatchObject({ id: connected.id, numbers: [inventory.number] });
    expect(await findProviderConnection(h.pools.app, 'telnyx', ORG)).toBeNull();
    expect(await findProviderConnection(h.pools.app, 'telnyx', inventory.organization)).toBeTruthy();
    const historic = await h.pools.admin.query<{ status: string; row_id: string }>(
      'SELECT m.status, m.channel_account_id AS row_id FROM messages m WHERE m.id = $1', [outgoing.id],
    );
    expect(historic.rows).toEqual([{ status: 'sent', row_id: channelAccountId }]);
    ok(await admin.call('own-providers.disconnect', { id: connected.id }), 'disconnect the own carrier');
    expect((await port.send({ ...textMessage, ref: outgoing.id, subAccountId: tenant }, write())).status).toBe('refused');
    expect(sharedSend).not.toHaveBeenCalled();
  } finally { await h.close(); }
}, 120_000);

it.each(['send refusal', 'delivery receipt'] as const)('records the named Telnyx STOP from a %s for its Sending business, and releases it on the recipient’s START', async source => {
  const stop = { code: '40300', title: 'Blocked due to STOP message' };
  const profileError = { code: '40300', title: 'Number is not associated with a messaging profile' };
  let nextError: typeof stop | null = null;
  let bareRefusal = false;
  let sends = 0;
  const carrier = fake(wire => {
    if (wire.method === 'GET') {
      const data = wire.path.includes('/messaging?') ? [messaging(FROM, PROFILE)] : [owned(FROM)];
      return answered(200, { data, meta: { total_pages: 1 } });
    }
    sends++;
    if (bareRefusal) return answered(403, {});
    if (source === 'send refusal' && nextError) return answered(403, { errors: [nextError] });
    return answered(200, { data: { id: 'outbound-' + sends } });
  });
  const verify = vi.fn((_kind: string, _provider: string, keys: Readonly<Record<string, string>>) => carrier.verify(keys));
  const h = await boot({ engine: true, dispatch: false, tools: deps => {
    const own = createPlatform({ pools: deps.pools, db: deps.db, now: deps.now,
      sendEmail: () => Promise.resolve(), ownProviders: { verify },
    }).tools.filter(tool => tool.name.startsWith('own-providers.'));
    return [...defaultTools(deps).filter(tool => !tool.name.startsWith('own-providers.')), ...own];
  } });
  try {
    const admin = rest(h, 'Acme Admin');
    ok(await admin.call('own-providers.connect', { kind: 'phone', provider: 'telnyx', keys: credentials,
      accepted: { wordingVersion: 'own-phone-carrier-v1' },
    }), 'connect the fake number');
    const lines = ok<{ channelAccounts: { address: string; id: string }[] }>(await admin.call('channel-accounts.list', {}), 'list available senders');
    const line = lines.channelAccounts.find(number => number.address === FROM);
    if (!line) throw new Error('Expected an imported sender');
    const person = await contact(h, TO);
    const sameAddressElsewhere = await contact(h, TO, 'Birch');
    const decision = (contactId: string, sub = 'Acme') => check(h, { contactId, channel: 'sms', purpose: 'informational:appointments' }, 'Owner of Harbor', sub);
    const entries = async () => (await ledger(h, { contactId: person })).entries;
    const hook = nativeHook(h, carrier);
    const port = telnyxTextRoute(h.pools.migrator, h.db, carrier, () => undefined);
    const worker = startHarnessDispatcher({
      system: h.pools.migrator, database: h.db, registry: h.registry, permissions: h.workerParts.permissions,
      operations: h.workerParts.operations, fakes: h.fakes, now: () => h.clock.now(), providers: { sms: port },
      ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
      onError: (where, error) => { throw new Error(where, { cause: error }); },
    });
    try {
      const message = async (error: typeof stop | null, receiptStatus = 'delivery_failed') => {
        nextError = error;
        const before = sends;
        const sent = ok<{ id: string }>(await admin.call('conversations.send', {
          contactId: person, channel: 'sms', channelAccountId: line.id, body: 'Your appointment time is confirmed.',
        }), 'queue the appointment text');
        await worker.settle();
        expect(sends).toBe(before + 1);
        if (source === 'delivery receipt' && error) {
          const callback = (JSON.parse(carrier.posted.at(-1)!.body.toString()) as { webhook_url: string }).webhook_url;
          const report = { id: 'outbound-' + sends, organization_id: ORG, messaging_profile_id: PROFILE,
            direction: 'outbound', type: 'SMS', from: { phone_number: FROM }, to: [{ phone_number: TO, status: receiptStatus }],
            webhook_url: callback, errors: [error] };
          for (let i = 0; i < 2; i++) expect((await hook.post('message.finalized', 'receipt-' + sends, report)).status).toBe(204);
        }
        await h.engine!.settle();
        const state = await h.pools.admin.query<{ status: string }>('SELECT status FROM messages WHERE id=$1', [sent.id]);
        return state.rows[0]?.status;
      };
      const allowed = await decision(person);
      expect(allowed.allowed).toBe(true);
      const otherBusiness = await decision(sameAddressElsewhere, 'Birch');
      expect(otherBusiness.allowed).toBe(true);
      expect(otherBusiness.sendingBusinessId).not.toBe(allowed.sendingBusinessId);
      if (source === 'delivery receipt') {
        expect(await message(stop, 'delivered')).toBe('delivered');
        expect(await decision(person)).toMatchObject({ allowed: true });
      }
      expect(await message(profileError)).toBe(source === 'send refusal' ? 'failed' : 'undelivered');
      expect(await decision(person)).toMatchObject({ allowed: true });
      expect((await entries()).filter(entry => entry.kind === 'carrier-block')).toEqual([]);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(await message(stop)).toBe(source === 'send refusal' ? 'failed' : 'undelivered');
      expect(await decision(person)).toMatchObject({ allowed: false });
      const blocks = (await entries()).filter(entry => entry.kind === 'carrier-block');
      expect(blocks.map(entry => entry.sendingBusinessId)).toEqual([allowed.sendingBusinessId]);
      expect(await decision(sameAddressElsewhere, 'Birch')).toMatchObject({ allowed: true });
      expect(verify).toHaveBeenCalledTimes(1);
      const incoming = { id: 'start-reply', organization_id: ORG, messaging_profile_id: PROFILE, direction: 'inbound',
        type: 'SMS', from: { phone_number: TO }, to: [{ phone_number: FROM }], text: 'START' };
      expect((await hook.post('message.received', 'start-event', incoming)).status).toBe(204);
      expect(await decision(person)).toMatchObject({ allowed: true });
      expect((await entries()).filter(entry => entry.kind === 'carrier-unblock')).toHaveLength(1);
      expect(await message(null)).toBe('sent');
      if (source === 'send refusal') {
        bareRefusal = true;
        expect(await message(null)).toBe('failed');
        expect(verify).toHaveBeenCalledTimes(2);
        expect(await decision(person)).toMatchObject({ allowed: true });
      }
    } finally { await worker.stop(); }
  } finally { await h.close(); }
}, 180_000);
