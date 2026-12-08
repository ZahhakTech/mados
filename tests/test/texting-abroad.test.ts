// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { textSegments } from '@mados/shared';
import { createTwilio, twilioSignature, type HttpAnswer, type HttpRequest } from '@mados/twilio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { HARNESS_PRICES } from '../src/modules/wallet.ts';
import { OWNER, ok, rest } from './attack-account.ts';
import { poll } from './attack-bulk-send.ts';
import { established } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await established(await boot({ template: await acceptanceTemplate(), engine: true }));
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 500_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const birch = () => rest(h, OWNER, 'Birch');
const acme = () => rest(h, OWNER, 'Acme');

const segment = (item: string): number => Number(HARNESS_PRICES[item]?.price ?? Number.NaN);

interface Sent {
  id: string;
  status: string;
  statusDetail: string | null;
  statusReason: string | null;
  channelAccountId: string | null;
  from: string | null;
  body: string;
}

let people = 0;
async function contact(place: 'Acme' | 'Birch', phone: string): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER, place).call('contacts.create', { firstName: `Abroad ${++people}`, phone }), `adding a Contact at ${phone}`).id;
}

async function text(place: 'Acme' | 'Birch', contactId: string, body: string): Promise<Sent> {
  const sent = ok<Sent>(await rest(h, OWNER, place).call('conversations.send', { contactId, channel: 'sms', body }), `texting from ${place}`);
  await h.engine?.settle();
  return ok<Sent>(await rest(h, OWNER, place).call('conversations.messages.get', { id: sent.id }), 'reading the text again');
}

async function textLines(place: 'Acme' | 'Birch', item: string, atLeast = 1): Promise<{ units: number; charge: number }[]> {
  return poll(async () => {
    const { usage } = ok<{ usage: { item: string; units: number; outcome: string; charge: { amountMicros: number } | null }[] }>(
      await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount(place).id, limit: 200 }),
      `reading ${place}'s usage`,
    );
    const lines = usage.filter((u) => u.item === item && u.charge !== null && u.units > 0).map((u) => ({ units: u.units, charge: u.charge?.amountMicros ?? 0 }));
    return lines.length >= atLeast ? lines : null;
  }, `${place}'s ${item} lines`);
}

const carried = (to: string) => h.fakes.sms.sent.filter((m) => m.to === to);

describe("a Georgian business's sender name", () => {
  const GE = '+995555100201';
  const GB = '+447700900311';
  const ES = '+34612300401';

  it('with nothing that reaches Georgia, says only a sender name does, and offers to set one up', async () => {
    const list = ok<{ countries: { country: string; route: unknown; missing: { reason: string; fix: { tool: string | null } } | null; price: { amountMicros: number } }[] }>(await birch().call('texting-countries.list', {}), 'reading where Birch can text');
    const georgia = list.countries.find((c) => c.country === 'GE');
    expect(georgia).toMatchObject({ route: null, missing: { reason: 'Only a sender name reaches Georgian phones.', fix: { tool: 'sender-names.set' } }, price: { amountMicros: 168_400 } });
  });

  it('is attached at the carrier and becomes an SMS Channel account that sends only', async () => {
    const set = ok<{ senderName: { id: string; name: string } | null }>(await birch().call('sender-names.set', { name: 'HACHLY' }), 'setting the sender name');
    expect(set.senderName?.name).toBe('HACHLY');
    expect([...h.fakes.carrier.senderNames.values()].map((s) => [s.name, s.ref])).toContainEqual(['HACHLY', `sender-name:${set.senderName?.id ?? ''}`]);
    const accounts = ok<{ channelAccounts: { id: string; channel: string; name: string; abilities: string[] }[] }>(await birch().call('channel-accounts.list', { channel: 'sms' }), "listing Birch's SMS accounts");
    expect(accounts.channelAccounts.find((a) => a.id === set.senderName?.id)).toMatchObject({ channel: 'sms', name: 'HACHLY', abilities: ['sms'] });
    const generic = await birch().call('sender-names.set', { name: 'INFO' });
    expect(generic.ok ? 'ok' : generic.error.code).toBe('invalid_input');
  });

  it('texts a Georgian phone, charged sms.out.ge a segment, says nobody can reply, and records its delivery', async () => {
    const who = await contact('Birch', GE);
    const sent = await text('Birch', who, 'Your appointment is tomorrow at 10:00.');
    const took = carried(GE).at(-1);
    expect(took?.from, 'the carrier took it from the sender name').toBe('HACHLY');
    expect(took?.senderRef).toMatch(/^sender-name:/);
    expect(sent.body, 'its first text says how to stop, not to reply STOP').toContain('replies to this sender are not read');
    expect(sent.body).not.toMatch(/reply STOP/i);
    const segments = textSegments(sent.body).segments;
    expect(await textLines('Birch', 'sms.out.ge')).toContainEqual({ units: segments, charge: segments * segment('sms.out.ge') });
    expect(segment('sms.out.ge')).toBe(168_400);
    const providerId = took?.id ?? '';
    const reported = await h.fakes.sms.report(providerId, 'delivered');
    expect(reported.status).toBe(200);
    await poll(async () => {
      const now = ok<Sent>(await birch().call('conversations.messages.get', { id: sent.id }), 'reading its status');
      return now.status === 'delivered' ? now : null;
    }, 'the text delivered');
  });

  it('texts a UK phone from the sender name where the business has no UK number, charged sms.out.gb', async () => {
    const who = await contact('Birch', GB);
    const estimate = ok<{ from: { name: string } | null; cost: { amountMicros: number } }>(await birch().call('phone.sms.estimate', { body: 'Hello', contactId: who }), 'estimating a text to the UK');
    expect(estimate).toMatchObject({ from: { name: 'HACHLY' }, cost: { amountMicros: 56_000 } });
    const sent = await text('Birch', who, 'Your order is ready.');
    expect(carried(GB).at(-1)?.from).toBe('HACHLY');
    const segments = textSegments(sent.body).segments;
    expect(await textLines('Birch', 'sms.out.gb')).toContainEqual({ units: segments, charge: segments * 56_000 });
  });

  it('refuses a text to a country whose line has no price in force, never sending it at the US price', async () => {
    const SE = '+46701234567';
    const who = await contact('Birch', SE);
    const estimate = ok<{ refuse: string | null; cost: { amountMicros: number } }>(await birch().call('phone.sms.estimate', { body: 'Hej', contactId: who }), 'estimating a text to Sweden');
    expect(estimate).toEqual(expect.objectContaining({ refuse: 'Not sent: texts to Sweden have no price here yet, so they are not sent.', cost: { amountMicros: 0, currency: 'USD' } }));
    const sent = await birch().call('conversations.send', { contactId: who, channel: 'sms', body: 'Hej' });
    expect(sent.ok ? 'sent' : sent.error.message).toContain('have no price here yet');
    expect(carried(SE)).toEqual([]);
    const list = ok<{ countries: { country: string; price: unknown; route: unknown; missing: { reason: string } | null }[] }>(await birch().call('texting-countries.list', {}), 'reading where Birch can text');
    expect(list.countries.find((c) => c.country === 'SE')).toMatchObject({ price: null, route: null, missing: { reason: 'Texts here have no price yet, so none are sent.' } });
  });

  it('a new name while Spain is pending ends the duty for the old one; asked again, one duty files the new name', async () => {
    ok(await birch().call('sender-names.set', { name: 'BirchOld' }), 'setting a first name');
    const first = ok<{ id: string }>(await birch().call('sender-names.registrations.request', { country: 'AT' }), 'asking Austria for it');
    ok(await birch().call('sender-names.set', { name: 'HACHLY' }), 'setting the name back');
    const open = async (id: string) => (await h.pools.migrator.query<{ input: { id: string } }>("SELECT input FROM operator_duties WHERE object_id = $1 AND done_at IS NULL AND closed_at IS NULL", [id])).rows;
    expect(await open(first.id), 'the old name is filed nowhere').toEqual([]);
    const second = ok<{ id: string; name: string; status: string }>(await birch().call('sender-names.registrations.request', { country: 'AT' }), 'asking Austria for the new name');
    expect([second.id === first.id, second.name, second.status]).toEqual([false, 'HACHLY', 'pending']);
    expect(await open(first.id)).toEqual([]);
    expect((await open(second.id)).map((d) => d.input.id)).toEqual([second.id]);
  });

  it('reaches Spain only once registered: unregistered it stops, pending it stops, and once our Operator approves it goes', async () => {
    const who = await contact('Birch', ES);
    const first = await text('Birch', who, 'Tu cita es mañana.');
    expect(first.status).toBe('blocked');
    expect(first.statusDetail).toContain('Register HACHLY in Spain first');
    expect(carried(ES)).toEqual([]);
    const asked = ok<{ id: string; status: string }>(await birch().call('sender-names.registrations.request', { country: 'ES' }), 'asking to register HACHLY in Spain');
    expect(asked.status).toBe('pending');
    const list = ok<{ countries: { country: string; registration: { status: string } | null; registrationWeeks: number | null }[] }>(await birch().call('texting-countries.list', {}), 'reading where Birch can text');
    expect(list.countries.find((c) => c.country === 'ES')).toMatchObject({ registration: { status: 'pending' }, registrationWeeks: 4 });
    const pending = await text('Birch', who, 'Tu cita es mañana.');
    expect(pending.statusDetail).toContain('waiting for its registration in Spain');
    const self = await birch().call('sender-names.registrations.decide', { id: asked.id, outcome: 'approved' });
    expect(self.ok ? 'ok' : self.error.code).toBe('forbidden');
    const { rows } = await h.pools.migrator.query<{ id: string }>("SELECT id::text FROM operator_duties WHERE object_id = $1 AND tool = 'sender-names.registrations.decide' AND done_at IS NULL", [asked.id]);
    const item = rows[0]?.id;
    expect(item, 'a duty in our operations queue').toBeDefined();
    ok(await h.operator('Harbor', { approved: false }).driver('internal').call('operations.duties.do', { itemId: item }), 'our Operator confirming the registration');
    const now = ok<{ registrations: { country: string; status: string }[] }>(await birch().call('sender-names.get', {}), 'reading the sender name');
    expect(now.registrations).toContainEqual(expect.objectContaining({ country: 'ES', status: 'approved' }));
    const sent = await text('Birch', who, 'Tu cita es mañana.');
    expect(sent.status).not.toBe('blocked');
    expect(carried(ES).at(-1)?.from).toBe('HACHLY');
    const segments = textSegments(sent.body).segments;
    expect(await textLines('Birch', 'sms.out.es')).toContainEqual({ units: segments, charge: segments * 87_500 });
  });
});

describe("a US business's numbers abroad, and a UK number", () => {
  const GE = '+995555100202';
  const UK = '+447700900312';
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');
  const UK_ADDRESS = { lines: ['10 Fleet Street'], city: 'London', region: null, postalCode: 'EC4Y 1AA', country: 'GB' };
  const US_ADDRESS = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

  it('stops a text from a US number to a Georgian phone, saying only a sender name reaches it, with the fix in Needs attention', async () => {
    ok(await acme().call('phone-numbers.buy', { number: '+12025550123', name: 'Acme main number', emergencyAddress: US_ADDRESS }), "buying Acme's US number");
    const who = await contact('Acme', GE);
    const sent = await text('Acme', who, 'Hello from Acme.');
    expect(sent.status).toBe('blocked');
    expect(sent.statusDetail).toContain('carriers in Georgia do not deliver texts from numbers of other countries');
    expect(sent.statusDetail).toContain('Only a sender name reaches Georgian phones');
    expect(carried(GE)).toEqual([]);
    const attention = JSON.stringify(ok(await acme().call('needs-attention.list', {}), 'reading Needs attention'));
    expect(attention).toContain('no-texting-route');
    expect(attention).toContain('sender-names.set');
    ok(await acme().call('sender-names.set', { name: 'AcmeDental' }), "setting Acme's sender name");
    const again = ok<Sent>(await acme().call('conversations.send', { contactId: who, channel: 'sms', body: 'Hello again from Acme.' }), 'texting the same Contact again');
    expect(again.status).not.toBe('blocked');
    expect(again.statusDetail).toContain('Sent from AcmeDental');
    await h.engine?.settle();
    expect(carried(GE).at(-1)?.from).toBe('AcmeDental');
    expect(JSON.stringify(ok(await acme().call('needs-attention.list', {}), 'reading Needs attention again'))).not.toContain('no-texting-route');
  });

  it("a text to a User's own mobile abroad is refused while its country has no price, and goes at its country's line once it has one", async () => {
    const sweden = await acme().call('users.phone-settings.update', { forwardTextsTo: '+46701234599' });
    expect(sweden.ok ? '' : sweden.error.message).toContain('no price here yet');
    expect(carried('+46701234599')).toEqual([]);
    const uk = '+447400123499';
    ok(await acme().call('users.phone-settings.update', { forwardTextsTo: uk }), `forwarding texts to ${uk}`);
    const code = await poll(async () => {
      await h.engine?.settle();
      return /\d{6}/.exec(carried(uk).at(-1)?.body ?? '')?.[0] ?? null;
    }, `the code texted to ${uk}`);
    ok(await acme().call('users.phone-settings.update', { forwardTextsCode: code }), `entering the code texted to ${uk}`);
    expect((await h.fakes.sms.receive({ from: '+12025550177', to: '+12025550123', body: 'Is my order ready?' })).status).toBe(200);
    await poll(async () => {
      await h.engine?.settle();
      return carried(uk).some((m) => m.body.includes('Is my order ready?')) ? true : null;
    }, 'the forward to the UK mobile at the carrier');
    expect((await textLines('Acme', 'sms.out.gb', 2)).length).toBeGreaterThanOrEqual(2);
    ok(await acme().call('users.phone-settings.update', { forwardTextsTo: null }), 'forwarding no more');
  });

  it('texts a UK phone from a UK mobile bought with its bundle, charged sms.out.gb, and takes the reply in the same conversation', async () => {
    const number = '+447700900500';
    h.fakes.carrier.offer([{ number, country: 'GB', type: 'mobile', abilities: ['sms', 'voice'] }]);
    const bundle = ok<{ id: string }>(
      await acme().call('regulatory-bundles.create', { country: 'GB', numberType: 'mobile', businessName: 'Acme Ltd', address: UK_ADDRESS, documents: [{ kind: 'proof-of-address', fileName: 'utility-bill.pdf', contentType: 'application/pdf', contentBase64: PDF }] }),
      "submitting Acme's UK mobile bundle",
    );
    await h.fakes.carrier.decide('regulatory-bundle', 'approved', { subject: 'Acme Ltd' });
    const bought = ok<{ id: string }>(await acme().call('phone-numbers.buy', { number, name: 'Acme UK', bundleId: bundle.id }), 'buying the UK mobile');
    const who = await contact('Acme', UK);
    const sent = await text('Acme', who, 'Your order is ready.');
    expect(sent.channelAccountId, 'it goes from the UK number').toBe(bought.id);
    expect(carried(UK).at(-1)?.from).toBe(number);
    expect(sent.body).toContain('Reply STOP to opt out.');
    const segments = textSegments(sent.body).segments;
    expect(await textLines('Acme', 'sms.out.gb')).toContainEqual({ units: segments, charge: segments * 56_000 });
    const reply = await h.fakes.sms.receive({ from: UK, to: number, body: 'Thank you!' });
    expect(reply.status).toBe(200);
    await h.engine?.settle();
    const { messages } = ok<{ messages: { direction: string; body: string; channelAccountId: string | null }[] }>(
      await acme().call('conversations.messages.list', { conversationId: (ok<{ conversationId: string }>(await acme().call('conversations.messages.get', { id: sent.id }), 'its conversation')).conversationId }),
      'reading the conversation',
    );
    expect(messages).toContainEqual(expect.objectContaining({ direction: 'inbound', body: 'Thank you!', channelAccountId: bought.id }));
  });
});

describe("our Twilio adapter's sender name", () => {
  const PARENT = `AC${'1'.repeat(32)}`;
  const SUB = `AC${'2'.repeat(32)}`;
  const SUB_TOKEN = 'subaccount-token';
  const REF = 'sender-name:019a0000-0000-7000-8000-00000000abcd';
  const HOOKS = 'https://hooks.baysidedental.example';
  const place = { accountId: '019a0000-0000-7000-8000-000000000001', subAccountId: '019a0000-0000-7000-8000-000000000002' };
  const services: { sid: string; friendly_name: string; alpha: { sid: string; alpha_sender: string }[] }[] = [];
  const posted: { path: string; form: URLSearchParams; auth: string | undefined }[] = [];
  const delivered: unknown[] = [];
  const hex = (n: number) => n.toString(16).padStart(32, '0');
  let made = 0;
  const json = (status: number, body: unknown): HttpAnswer => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });
  function transport(request: HttpRequest): Promise<HttpAnswer> {
    const url = new URL(request.url);
    const form = new URLSearchParams(request.body?.toString('utf8') ?? '');
    if (request.method !== 'GET') posted.push({ path: url.pathname, form, auth: request.headers['authorization'] });
    const service = services.find((s) => url.pathname.startsWith(`/v1/Services/${s.sid}`));
    if (url.pathname === '/v1/Services' && request.method === 'GET') return Promise.resolve(json(200, { services: services.map((s) => ({ sid: s.sid, friendly_name: s.friendly_name })) }));
    if (url.pathname === '/v1/Services' && request.method === 'POST') {
      const s = { sid: `MG${hex(++made)}`, friendly_name: form.get('FriendlyName') ?? '', alpha: [] };
      services.push(s);
      return Promise.resolve(json(201, { sid: s.sid }));
    }
    if (service && url.pathname.endsWith('/AlphaSenders') && request.method === 'GET') return Promise.resolve(json(200, { alpha_senders: service.alpha }));
    if (service && url.pathname.endsWith('/AlphaSenders') && request.method === 'POST') {
      const a = { sid: `AI${hex(++made)}`, alpha_sender: form.get('AlphaSender') ?? '' };
      service.alpha.push(a);
      return Promise.resolve(json(201, a));
    }
    if (service && request.method === 'DELETE') {
      service.alpha = service.alpha.filter((a) => !url.pathname.endsWith(a.sid));
      return Promise.resolve({ status: 204, headers: {}, body: Buffer.alloc(0) });
    }
    if (url.pathname.endsWith('/Messages.json') && request.method === 'POST') return Promise.resolve(json(201, { sid: `SM${hex(++made)}`, body: form.get('Body') }));
    return Promise.resolve(json(404, { code: 20404, message: 'Not found' }));
  }
  const connection = (secret: string) => ({ id: '019a0000-0000-7000-8000-0000000000c1', ...place, secrets: [secret] });

  function twilio() {
    return createTwilio({
      settings: { accountSid: PARENT, username: PARENT, password: 'parent-token', isvProfile: null, light: null, noticesEmail: null },
      system: h.pools.migrator,
      hookBase: HOOKS,
      numbersKey: Buffer.alloc(32, 7),
      monthlyPrice: () => 1_000_000,
      findConnection: (_provider, ref) => Promise.resolve(ref === SUB ? connection(SUB_TOKEN) : ref === REF ? connection('sender-secret') : null),
      deliver: (_path, body) => {
        delivered.push(JSON.parse(body));
        return Promise.resolve(new Response(null, { status: 200 }));
      },
      transport,
    });
  }

  it("puts the name on a Messaging Service of the subaccount's own, signed in as it, once however often it is asked", async () => {
    const t = twilio();
    const first = await t.carrier.senderName(SUB, 'HACHLY', { ref: REF });
    const again = await t.carrier.senderName(SUB, 'HACHLY', { ref: REF });
    expect(first.ok && again.ok && first.ref === again.ref && first.ref.startsWith('AI')).toBe(true);
    expect(services.map((s) => [s.friendly_name, s.alpha.map((a) => a.alpha_sender)])).toEqual([['mados sender name', ['HACHLY']]]);
    expect(posted.filter((p) => p.path.endsWith('/AlphaSenders')).map((p) => p.form.get('AlphaSender'))).toEqual(['HACHLY']);
    expect(posted.every((p) => p.auth === `Basic ${Buffer.from(`${SUB}:${SUB_TOKEN}`).toString('base64')}`), 'signed in as the subaccount').toBe(true);
    expect((await t.carrier.senderName(SUB, 'ACMEDENT', { ref: REF })).ok).toBe(true);
    expect(services[0]?.alpha.map((a) => a.alpha_sender)).toEqual(['ACMEDENT']);
    expect((await t.carrier.senderName(SUB, 'HACHLY', { ref: REF })).ok).toBe(true);
  });

  it('sends from the name through that service, its report URL naming the ref, and binds the report to it', async () => {
    const t = twilio();
    const sms = t.sendProviders['sms'];
    if (!sms) throw new Error('no sms provider');
    const sent = await sms.send({ ref: randomUUID(), channel: 'sms', purpose: 'informational:appointments', from: 'HACHLY', account: REF, to: '+995555100299', body: 'Your visit is tomorrow.' }, { timeoutMs: 15_000, mayWrite: () => true });
    expect(sent.status).toBe('sent');
    const message = posted.filter((p) => p.path.endsWith('/Messages.json')).at(-1);
    expect(message?.path).toBe(`/2010-04-01/Accounts/${SUB}/Messages.json`);
    expect([message?.form.get('From'), message?.form.get('MessagingServiceSid'), message?.form.get('StatusCallback')]).toEqual(['HACHLY', services[0]?.sid, `${HOOKS}/twilio/messages/status?sender=${encodeURIComponent(REF)}#rc=3&rp=ct,5xx,rt`]);
    const other = await sms.send({ ref: randomUUID(), channel: 'sms', purpose: 'informational:appointments', from: 'OTHER', account: REF, to: '+995555100299', body: 'Hi' }, { timeoutMs: 15_000, mayWrite: () => true });
    expect(other.status).toBe('refused');

    const route = t.routes.find((r) => r.path === '/twilio/messages/status');
    if (!route) throw new Error('no status route');
    const url = `${HOOKS}/twilio/messages/status?sender=${encodeURIComponent(REF)}`;
    const post = (params: Record<string, string>) =>
      route.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(SUB_TOKEN, url, params) }, body: new URLSearchParams(params).toString() }));
    const report = { MessageSid: `SM${hex(77)}`, AccountSid: SUB, From: 'HACHLY', To: '+995555100299', MessageStatus: 'delivered' };
    expect((await post(report)).status).toBe(200);
    const handed = delivered.at(-1) as { connection: string; payload: string };
    expect(handed.connection).toBe(REF);
    expect(JSON.parse(handed.payload)).toMatchObject({ From: REF, MessageStatus: 'delivered' });
    expect((delivered.at(-1) as { connection: string }).connection).toBe(REF);
    expect((await post({ ...report, AccountSid: `AC${'3'.repeat(32)}` })).status).toBe(403);
    expect((await post({ ...report, From: '+995555100299' })).status).toBe(403);
  });
});
