// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import { SENDING_SEAM, relaySending, type SendingProvider } from '@mados/email';
import { relaySendProvider, sendSeam, servedSendProvider, type SendProvider, type SendRequest, type SendResult } from '@mados/engine';
import { CALL_FALLBACK_ANSWER, CARRIER_SEAM, relayCarrier, type Carrier } from '@mados/phone';
import { RELAY_CALL_PATH, RelayRefusal, RelayUncertain, createRelay, relayConnector, serve, signRelay, type RelayCall, type RelayInstall, type RelayOptions } from '@mados/relay';

const RELAY = 'https://relay.test';
const T0 = Date.parse('2026-11-10T12:00:00Z');
const KEY = { id: 'rk_a', secret: 'secret-of-install-a' };
const INSTALL: RelayInstall = { id: 'install_a', secrets: [KEY.secret] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('the call answered, and was expected to throw');
}

interface Sent {
  id: string;
  call: RelayCall;
  status: number | null;
}

function relayOver(serving: (now: () => number) => RelayOptions['seams'], options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const clock = { now: T0 };
  const relay = createRelay({ installs: (keyId) => Promise.resolve(keyId === KEY.id ? INSTALL : null), seams: serving(() => clock.now), now: () => clock.now, ...options });
  const sent: Sent[] = [];
  const state = { down: false, lose: 0 };
  const connector = relayConnector({
    url: RELAY,
    key: KEY,
    now: () => clock.now,
    fetch: async (request) => {
      const entry: Sent = { id: request.headers.get('webhook-id') ?? '', call: JSON.parse(await request.clone().text()) as RelayCall, status: null };
      sent.push(entry);
      if (state.down) throw new TypeError('fetch failed: the relay did not answer');
      const response = await relay.fetch(request);
      if (state.lose > 0 && response.status === 200) {
        state.lose--;
        throw new TypeError('fetch failed: the connection closed before the relay answered');
      }
      entry.status = response.status;
      return response;
    },
  });
  return { clock, connector, sent, state, relay };
}

function fakeTexts() {
  const taken: SendRequest[] = [];
  const lookups: string[] = [];
  const next: (SendResult | Error)[] = [];
  let gate: Promise<void> | null = null;
  const provider: SendProvider = {
    async send(request, options) {
      if (gate) await gate;
      if (!options.mayWrite()) return { status: 'not_written' };
      const outcome = next.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome !== undefined && outcome.status !== 'sent') return outcome;
      taken.push(request);
      return { status: 'sent', providerId: `SM${taken.length}` };
    },
    lookup(ref) {
      lookups.push(ref);
      const at = taken.findIndex((request) => request.ref === ref);
      return Promise.resolve(at < 0 ? false : { providerId: `SM${at + 1}` });
    },
  };
  return {
    provider,
    taken,
    lookups,
    next,
    hold(): () => void {
      let release = (): void => undefined;
      gate = new Promise<void>((resolve) => (release = resolve));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

function texts(options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const carrier = fakeTexts();
  const w = relayOver((now) => [serve(sendSeam('sms'), servedSendProvider(carrier.provider, now)), serve(sendSeam('mms'), servedSendProvider(carrier.provider, now))], options);
  return { ...w, carrier, sms: relaySendProvider(w.connector, 'sms'), mms: relaySendProvider(w.connector, 'mms') };
}

const text = (over: Partial<SendRequest> = {}): SendRequest => ({ ref: '0197a3c2-0000-7000-8000-000000000001', channel: 'sms', to: '+15550100', from: '+12025550123', body: 'Hi Ada, your clean is on Friday at 10:00. ż – 你好 👋', purpose: 'informational:appointment', subAccountId: 'sub_acme', ...over });
const may = { timeoutMs: 10_000, mayWrite: () => true };

describe('a text through the relay', () => {
  it("is the provider's own send with the request whole, under the id send.<channel>:<its reference>, for its Sub-account", async () => {
    const w = texts();
    expect(await w.sms.send(text(), may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(w.carrier.taken).toEqual([text()]);
    expect(w.sent).toEqual([{ id: 'send.sms:0197a3c2-0000-7000-8000-000000000001', call: { seam: 'send.sms', method: 'send', args: [text(), { timeoutMs: 10_000 }], subAccountId: 'sub_acme' }, status: 200 }]);
    const mms = text({ ref: '0197a3c2-0000-7000-8000-000000000002', channel: 'mms', media: [{ fileName: 'a.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=' }] });
    expect(await w.mms.send(mms, may)).toEqual({ status: 'sent', providerId: 'SM2' });
    expect(w.carrier.taken[1]).toEqual(mms);
    expect([w.sent[1]?.id, w.sent[1]?.call.seam]).toEqual(['send.mms:0197a3c2-0000-7000-8000-000000000002', 'send.mms']);
  });

  it('that went is kept under its reference: sent again, the carrier is asked nothing and the answer is the same', async () => {
    const w = texts({ price: () => ({ micros: 7_900, currency: 'USD' }) });
    const first = await w.sms.send(text(), may);
    for (let n = 0; n < 3; n++) expect(await w.sms.send(text(), may)).toEqual(first);
    expect(w.carrier.taken).toHaveLength(1);
    expect(new Set(w.sent.map((s) => s.id)).size).toBe(1);
    expect(await w.sms.send(text({ ref: 'another' }), may)).toEqual({ status: 'sent', providerId: 'SM2' });
    expect(w.carrier.taken).toHaveLength(2);
  });

  it('sent again under its reference with its body written again is the same send, answered and not sent; for another recipient or from another number it is refused (relay_422), never answered as sent', async () => {
    const w = texts();
    const first = await w.sms.send(text(), may);
    expect(await w.sms.send(text({ body: 'Hi Ada, your clean is on Friday at 10:00. Reply STOP to opt out.' }), may)).toEqual(first);
    expect(w.carrier.taken).toHaveLength(1);
    const reason = 'This id was used for a different call.';
    expect(await w.sms.send(text({ to: '+15550199' }), may)).toEqual({ status: 'refused', reason, code: 'relay_422' });
    expect(await w.sms.send(text({ from: '+12025550124' }), may)).toEqual({ status: 'refused', reason, code: 'relay_422' });
    expect(w.carrier.taken).toHaveLength(1);
    expect(w.sent.map((s) => s.status)).toEqual([200, 200, 422, 422]);
  });

  it('that did not go leaves the call open, whatever its end: sent again under its reference, the carrier is asked again', async () => {
    const w = texts();
    const ends: SendResult[] = [{ status: 'refused', reason: 'The carrier filtered this message.', code: '30007' }, { status: 'throttled', retryAfterSeconds: 60 }, { status: 'unavailable' }, { status: 'uncertain' }, { status: 'not_written' }];
    w.carrier.next.push(...ends, Object.assign(new Error('The carrier could not be reached.'), { code: 'ECONNRESET' }));
    for (const end of ends) expect(await w.sms.send(text(), may)).toEqual(end);
    const error = await thrown(w.sms.send(text(), may));
    expect(error).not.toBeInstanceOf(RelayRefusal);
    expect(error).not.toBeInstanceOf(RelayUncertain);
    expect({ message: (error as Error).message, code: (error as { code?: unknown }).code }).toEqual({ message: 'The carrier could not be reached.', code: 'ECONNRESET' });
    expect(w.carrier.taken).toEqual([]);
    expect(await w.sms.send(text(), may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(await w.sms.send(text(), may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(w.carrier.taken).toHaveLength(1);
    expect(new Set(w.sent.map((s) => s.id))).toEqual(new Set(['send.sms:0197a3c2-0000-7000-8000-000000000001']));
    expect(w.sent.map((s) => s.status)).toEqual([200, 200, 200, 200, 200, 200, 200, 200]);
  });

  it("regression: the relay refuses for a cause that passes was `refused`: its balance (402), a key it does not take now (401), its rate limit (429), a limit or a suspension (403 `limit`, `suspended`) are `unavailable` with the relay's reason, it did not go, and it goes under the same reference once the relay lets it", async () => {
    let refuse: { status: 402 | 403 | 429; reason: string; code?: string } | null = { status: 402, reason: "The install's balance cannot cover this text." };
    const w = texts({ guard: () => Promise.resolve(refuse) });
    expect(await w.sms.send(text(), may)).toEqual({ status: 'unavailable', reason: "The install's balance cannot cover this text." });
    for (const next of [
      { status: 403 as const, reason: 'This install has reached its limit of texts for today.', code: 'limit' },
      { status: 403 as const, reason: 'This install is suspended.', code: 'suspended' },
      { status: 429 as const, reason: 'Too many calls: try again shortly.' },
    ]) {
      refuse = next;
      expect(await w.sms.send(text(), may), `${next.status} ${next.code ?? ''}`).toEqual({ status: 'unavailable', reason: next.reason });
    }
    expect(w.carrier.taken).toEqual([]);
    refuse = null;
    const stranger = relaySendProvider(relayConnector({ url: RELAY, key: { id: KEY.id, secret: 'not-the-secret' }, fetch: (request) => w.relay.fetch(request), now: () => w.clock.now }), 'sms');
    expect(await stranger.send(text(), may)).toEqual({ status: 'unavailable', reason: 'The relay key or the signature is not one the relay knows.' });
    expect(w.carrier.taken).toEqual([]);
    expect(await w.sms.send(text(), may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(w.sent.map((s) => [s.id, s.status])).toEqual([402, 403, 403, 429, 200].map((status) => ['send.sms:0197a3c2-0000-7000-8000-000000000001', status]));
  });

  it("the relay refuses for good is `refused` with the relay's reason and relay_<status>: a 403 `level` (the seam needs an Approved install), a 403 with no code or another (a rule of the relay's own), a seam it does not serve (404)", async () => {
    let refuse: { status: 402 | 403 | 429; reason: string; code?: string } | null = { status: 403, reason: 'send.sms needs an Approved install, and this one is Instant.', code: 'level' };
    const w = texts({ guard: () => Promise.resolve(refuse) });
    expect(await w.sms.send(text(), may)).toEqual({ status: 'refused', reason: 'send.sms needs an Approved install, and this one is Instant.', code: 'relay_403' });
    refuse = { status: 403, reason: 'This number is not one this install holds.' };
    expect(await w.sms.send(text(), may)).toEqual({ status: 'refused', reason: 'This number is not one this install holds.', code: 'relay_403' });
    refuse = { status: 403, reason: 'This person answered STOP.', code: 'stopped' };
    expect(await w.sms.send(text(), may)).toEqual({ status: 'refused', reason: 'This person answered STOP.', code: 'relay_403' });
    refuse = null;
    expect(await relaySendProvider(w.connector, 'fax').send(text({ channel: 'fax' }), may)).toEqual({ status: 'refused', reason: 'The relay does not serve send.fax.send.', code: 'relay_404' });
    expect(w.carrier.taken).toEqual([]);
  });

  it('the relay does not answer is `uncertain`, never a refusal; the lookup then proves nothing while the relay is down, and that nothing went once it is back', async () => {
    const w = texts();
    w.state.down = true;
    expect(await w.sms.send(text(), may)).toEqual({ status: 'uncertain' });
    expect(await w.sms.lookup(text().ref)).toBeNull();
    w.state.down = false;
    expect(await w.sms.lookup(text().ref)).toBe(false);
    expect(w.carrier.lookups).toEqual([text().ref]);
    expect(w.carrier.taken).toEqual([]);
    expect(await w.sms.send(text(), may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(w.carrier.taken).toHaveLength(1);
  });

  it('whose answer is lost on the way back is `uncertain`; the lookup finds it at the carrier, and sent again under its reference it is answered, not sent twice', async () => {
    const w = texts();
    w.state.lose = 1;
    expect(await w.sms.send(text(), may)).toEqual({ status: 'uncertain' });
    expect(w.carrier.taken).toHaveLength(1);
    expect(await w.sms.lookup(text().ref)).toEqual({ providerId: 'SM1' });
    expect(w.carrier.lookups).toEqual([text().ref]);
    expect(await w.sms.send(text(), may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(w.carrier.taken).toHaveLength(1);
  });

  it('is looked up under an id of its own, never the send\'s: a lookup after a send that went asks the carrier, each time', async () => {
    const w = texts();
    await w.sms.send(text(), may);
    expect(await w.sms.lookup(text().ref)).toEqual({ providerId: 'SM1' });
    expect(await w.sms.lookup(text().ref)).toEqual({ providerId: 'SM1' });
    expect(await w.sms.lookup('a reference the carrier never saw')).toBe(false);
    expect(w.carrier.lookups).toHaveLength(3);
    const ids = w.sent.slice(1).map((s) => s.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(UUID);
    expect(w.sent.slice(1).map((s) => s.call)).toEqual([text().ref, text().ref, 'a reference the carrier never saw'].map((ref) => ({ seam: 'send.sms', method: 'lookup', args: [ref] })));
  });

  it('the runner may no longer write is not handed to the relay at all: `not_written`', async () => {
    const w = texts();
    expect(await w.sms.send(text(), { timeoutMs: 10_000, mayWrite: () => false })).toEqual({ status: 'not_written' });
    expect(w.sent).toEqual([]);
    expect(w.carrier.taken).toEqual([]);
  });

  it('is not written to the carrier once timeoutMs has passed since the call arrived at the relay', async () => {
    const w = texts();
    const release = w.carrier.hold();
    const sending = w.sms.send(text(), { timeoutMs: 10_000, mayWrite: () => true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    w.clock.now = T0 + 11_000;
    release();
    expect(await sending).toEqual({ status: 'not_written' });
    expect(w.carrier.taken).toEqual([]);
    const again = w.carrier.hold();
    const second = w.sms.send(text(), { timeoutMs: 10_000, mayWrite: () => true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    w.clock.now += 9_000;
    again();
    expect(await second).toEqual({ status: 'sent', providerId: 'SM1' });
  });
});

const CARRIER_METHODS = ['openAccount', 'search', 'offered', 'buy', 'release', 'restore', 'move', 'emergencyAddress', 'submit', 'joinCampaign', 'useCases', 'withdraw', 'confirm', 'brand', 'lookup', 'call', 'whatsAppNumber', 'whatsAppCallPermission', 'requestWhatsAppCallPermission', 'control', 'drop', 'verificationCall', 'portOutPin', 'softphoneToken', 'callCountries', 'senderName', 'requirements'];
const REFUSING = ['buy', 'move', 'emergencyAddress', 'joinCampaign', 'withdraw', 'brand', 'call', 'whatsAppNumber', 'requestWhatsAppCallPermission', 'control', 'drop', 'portOutPin', 'callCountries', 'senderName'];

function fakeCarrier() {
  const asked: { method: string; args: unknown[] }[] = [];
  const next = new Map<string, unknown[]>();
  const target = Object.fromEntries(
    CARRIER_METHODS.map((method) => [
      method,
      (...args: unknown[]): Promise<unknown> => {
        asked.push({ method, args });
        const queued = next.get(method)?.shift();
        if (queued instanceof Error) return Promise.reject(queued);
        return Promise.resolve(queued === undefined ? { ok: true, ref: `${method}-${asked.length}` } : queued);
      },
    ]),
  );
  return {
    target: { provider: 'twilio', ...target } as unknown as Carrier,
    asked,
    of: (method: string) => asked.filter((a) => a.method === method),
    answers(method: string, ...values: unknown[]) {
      next.set(method, [...(next.get(method) ?? []), ...values]);
    },
  };
}

function phone(options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const carrier = fakeCarrier();
  const w = relayOver(() => [serve(CARRIER_SEAM, carrier.target)], options);
  return { ...w, carrier, via: relayCarrier(w.connector) };
}

const CALL = { from: '+12025550123', to: '+15550100', callerName: 'Acme', emergency: false, emergencyAddress: null, ringUser: 'user_sam', record: false, notice: false };
const ASK = 'operation:0197a3c2-1111-7000-8000-000000000001';

describe('the carrier through the relay', () => {
  it('is every method of the carrier the page lists, each run with its own arguments, and its name', async () => {
    expect([...CARRIER_SEAM.methods].sort()).toEqual([...CARRIER_METHODS].sort());
    expect(CARRIER_SEAM.name).toBe('phone.carrier');
    const w = phone();
    const via = w.via as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const method of CARRIER_METHODS) {
      const args = [`${method}-first`, { nested: { list: [1, 'two', null, true] }, unicode: 'ż – 你好 👋' }];
      expect(await via[method]?.(...args), method).toEqual({ ok: true, ref: `${method}-${w.carrier.asked.length}` });
      expect(w.carrier.asked.at(-1), method).toEqual({ method, args });
    }
    expect(w.sent.map((s) => [s.call.seam, s.call.method, s.status])).toEqual(CARRIER_METHODS.map((method) => ['phone.carrier', method, 200]));
    expect(w.via.provider).toBe('twilio');
    expect(relayCarrier(w.connector, { provider: 'carrier' }).provider).toBe('carrier');
    const plain = relayCarrier(w.connector, { optional: [] });
    expect([typeof plain.joinCampaign, typeof plain.useCases, typeof plain.withdraw, typeof plain.softphoneToken, typeof plain.callCountries, typeof plain.senderName, typeof plain.buy]).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'function']);
  });

  it('gives a purchase, a call, a voicemail drop, a verification call and a submission ids that are the same when retried, and every other ask a random one', async () => {
    const w = phone();
    const submitted = { legalName: 'Acme LLC', taxId: '12-3456789' };
    await w.via.buy('+12025550123', { account: 'AC_acme', bundleRef: null, ask: ASK });
    await w.via.call({ ...CALL, ask: ASK });
    await w.via.drop({ from: '+12025550123', to: '+15550100', script: 'Hi, a reminder of your visit.', ask: ASK });
    await w.via.verificationCall('+15550177', { account: 'AC_acme', ask: ASK });
    await w.via.submit('a2p-brand', 'Acme LLC', submitted, { account: 'AC_acme', id: 'brand_1' });
    const ids = w.sent.map((s) => s.id);
    expect(ids.slice(0, 4)).toEqual([`phone.carrier:buy:${ASK}:+12025550123`, `phone.carrier:call:${ASK}:+12025550123:+15550100`, `phone.carrier:drop:${ASK}:+12025550123:+15550100`, `phone.carrier:verificationCall:${ASK}:+15550177`]);
    expect(ids[4]).toMatch(/^phone\.carrier:submit:a2p-brand:brand_1:[0-9a-f]{24}$/);
    await w.via.submit('a2p-brand', 'Acme LLC', submitted, { account: 'AC_acme', id: 'brand_1' });
    await w.via.submit('a2p-brand', 'Acme LLC', { ...submitted, taxId: '98-7654321' }, { account: 'AC_acme', id: 'brand_1' });
    await w.via.submit('a2p-brand', 'Acme Holdings LLC', submitted, { account: 'AC_acme', id: 'brand_1' });
    expect(w.sent[5]?.id).toBe(ids[4]);
    expect(new Set([ids[4], w.sent[6]?.id, w.sent[7]?.id]).size).toBe(3);
    await w.via.buy('+12025550124', { account: 'AC_acme', bundleRef: null, ask: ASK });
    await w.via.buy('+12025550123', { account: 'AC_acme', bundleRef: null, ask: 'operation:another' });
    expect(w.sent.slice(8).map((s) => s.id)).toEqual([`phone.carrier:buy:${ASK}:+12025550124`, 'phone.carrier:buy:operation:another:+12025550123']);
    const before = w.sent.length;
    await w.via.buy('+12025550125', { account: 'AC_acme', bundleRef: null });
    await w.via.call(CALL);
    await w.via.search({ country: 'US', areaCode: '202', limit: 5 });
    await w.via.search({ country: 'US', areaCode: '202', limit: 5 });
    await w.via.release('PN1');
    await w.via.openAccount('sub_acme');
    await w.via.submit('a2p-brand', 'Acme LLC', submitted, { account: 'AC_acme' });
    const random = w.sent.slice(before).map((s) => s.id);
    for (const id of random) expect(id).toMatch(UUID);
    expect(new Set(random).size).toBe(random.length);
  });

  it('names the Sub-account a carrier account is opened for, so the relay can meter and limit by it', async () => {
    const w = phone();
    w.carrier.answers('openAccount', { account: 'AC_acme', secret: 'whsec_acme' });
    expect(await w.via.openAccount('sub_acme', { group: 'standard' })).toEqual({ account: 'AC_acme', secret: 'whsec_acme' });
    expect(w.sent[0]?.call).toEqual({ seam: 'phone.carrier', method: 'openAccount', args: ['sub_acme', { group: 'standard' }], subAccountId: 'sub_acme' });
  });

  it('keeps what the carrier did: a purchase, a call, a drop and a verification call asked again under the same ask reach the carrier once', async () => {
    const w = phone();
    w.carrier.answers('verificationCall', { ref: 'CA9', code: '482913', flow: 'spoken' });
    const asks: [string, () => Promise<unknown>][] = [
      ['buy', () => w.via.buy('+12025550123', { account: 'AC_acme', bundleRef: null, ask: ASK })],
      ['call', () => w.via.call({ ...CALL, ask: ASK })],
      ['drop', () => w.via.drop({ from: '+12025550123', to: '+15550100', script: 'Hi.', ask: ASK })],
      ['verificationCall', () => w.via.verificationCall('+15550177', { account: 'AC_acme', ask: ASK })],
    ];
    for (const [method, ask] of asks) {
      const first = await ask();
      expect(await ask(), method).toEqual(first);
      expect(await ask(), method).toEqual(first);
      expect(w.carrier.of(method), `${method}: asks the carrier heard`).toHaveLength(1);
    }
    w.state.lose = 1;
    const lost = await thrown(w.via.call({ ...CALL, to: '+15550199', ask: ASK }));
    expect(lost).toBeInstanceOf(RelayUncertain);
    expect(await w.via.call({ ...CALL, to: '+15550199', ask: ASK })).toMatchObject({ ok: true });
    expect(w.carrier.of('call')).toHaveLength(2);
  });

  it("leaves open what the carrier did not do: its refusal, a rejected submission and an error are asked of the carrier again under the same id", async () => {
    const w = phone();
    w.carrier.answers('buy', { ok: false, reason: 'The carrier no longer offers this number.' }, Object.assign(new Error('The carrier did not answer in time.'), { code: 'ETIMEDOUT' }));
    const buy = () => w.via.buy('+12025550123', { account: 'AC_acme', bundleRef: null, ask: ASK });
    expect(await buy()).toEqual({ ok: false, reason: 'The carrier no longer offers this number.' });
    const error = await thrown(buy());
    expect(error).not.toBeInstanceOf(RelayRefusal);
    expect(error).not.toBeInstanceOf(RelayUncertain);
    expect({ message: (error as Error).message, code: (error as { code?: unknown }).code }).toEqual({ message: 'The carrier did not answer in time.', code: 'ETIMEDOUT' });
    expect(await buy()).toEqual({ ok: true, ref: 'buy-3' });
    expect(await buy()).toEqual({ ok: true, ref: 'buy-3' });
    expect(w.carrier.of('buy')).toHaveLength(3);
    expect(new Set(w.sent.map((s) => s.id))).toEqual(new Set([`phone.carrier:buy:${ASK}:+12025550123`]));
    w.carrier.answers('submit', { ref: 'BN1', status: 'rejected', reason: 'The tax id does not match.' }, { ref: 'BN1', status: 'pending' });
    const submit = () => w.via.submit('a2p-brand', 'Acme LLC', { taxId: '12-3456789' }, { account: 'AC_acme', id: 'brand_1' });
    expect(await submit()).toMatchObject({ status: 'rejected' });
    expect(await submit()).toMatchObject({ status: 'pending' });
    expect(await submit()).toMatchObject({ status: 'pending' });
    expect(w.carrier.of('submit')).toHaveLength(2);
  });

  it("answers the relay's refusal as the method's own refused answer where it has one, and throws it with its reason elsewhere; nothing reaches the carrier", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = { status: 402, reason: "The install's balance cannot cover this." };
    const w = phone({ guard: () => Promise.resolve(refuse) });
    const via = w.via as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const method of CARRIER_METHODS) {
      const args = method === 'call' || method === 'drop' ? [{ ...CALL, script: 'Hi.', ask: ASK }] : ['+12025550123', { account: 'AC_acme', bundleRef: null, ask: ASK }];
      if (REFUSING.includes(method)) {
        expect(await via[method]?.(...args), method).toEqual({ ok: false, reason: "The install's balance cannot cover this." });
      } else {
        const error = await thrown(via[method]?.(...args) ?? Promise.resolve());
        expect(error, method).toBeInstanceOf(RelayRefusal);
        expect({ status: (error as RelayRefusal).status, message: (error as RelayRefusal).message }, method).toEqual({ status: 402, message: "The install's balance cannot cover this." });
      }
    }
    expect(w.carrier.asked).toEqual([]);
    refuse = null;
    expect(await w.via.buy('+12025550123', { account: 'AC_acme', bundleRef: null, ask: ASK })).toEqual({ ok: true, ref: 'buy-1' });
  });

  it('throws when the relay does not answer, for every method: not known is never a refusal, and nothing is asked twice by itself', async () => {
    const w = phone();
    const via = w.via as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    w.state.down = true;
    for (const method of CARRIER_METHODS) {
      const error = await thrown(via[method]?.({ ...CALL, ask: ASK }, { ask: ASK }) ?? Promise.resolve());
      expect(error, method).toBeInstanceOf(RelayUncertain);
    }
    expect(w.sent).toHaveLength(CARRIER_METHODS.length);
    expect(w.carrier.asked).toEqual([]);
  });

  it("has the page's fallback answer for a live call event the install did not answer", () => {
    expect(CALL_FALLBACK_ANSWER).toEqual({ data: { instructions: '<Say>We cannot take your call right now. Please try again later.</Say><Hangup/>' } });
  });

  it("regression: a purchase the relay made, whose answer was lost, was answered `ok: false` when asked again once the guard refused: it is answered with what the relay did, and the carrier sold it once", async () => {
    let balance = 1_250_000;
    const w = phone({
      guard: () => Promise.resolve(balance <= 0 ? { status: 402 as const, reason: "The install's balance cannot cover this." } : null),
      price: () => {
        balance -= 1_250_000;
        return { micros: 1_250_000, currency: 'USD' };
      },
    });
    const buy = () => w.via.buy('+12025550123', { account: 'AC_acme', bundleRef: null, ask: ASK });
    w.state.lose = 1;
    expect(await thrown(buy())).toBeInstanceOf(RelayUncertain);
    expect(w.carrier.of('buy')).toHaveLength(1);
    expect(await buy()).toEqual({ ok: true, ref: 'buy-1' });
    expect(w.carrier.of('buy')).toHaveLength(1);
    expect(await w.via.buy('+12025550124', { account: 'AC_acme', bundleRef: null, ask: ASK })).toEqual({ ok: false, reason: "The install's balance cannot cover this." });
  });
});

const PLACE = { accountId: 'acc_harbor', subAccountId: 'sub_acme' };

function fakeSending() {
  const asked: { method: string; args: unknown[] }[] = [];
  const next: (Awaited<ReturnType<NonNullable<SendingProvider['domain']>>> | Error)[] = [];
  const provider: SendingProvider = {
    name: 'ses',
    signingSecret(ref) {
      asked.push({ method: 'signingSecret', args: [ref] });
      return `the-relay-s-secret-for-${ref}`;
    },
    domain(...args) {
      asked.push({ method: 'domain', args });
      const outcome = next.shift() ?? { ready: true };
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
  };
  return { provider, asked, next };
}

function email(options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const sending = fakeSending();
  const mail = fakeTexts();
  const w = relayOver((now) => [serve(SENDING_SEAM, sending.provider), serve(sendSeam('email'), servedSendProvider(mail.provider, now))], options);
  const secrets: string[] = [];
  const via = relaySending(w.connector, { signingSecret: (ref) => (secrets.push(ref), `the-install-s-secret-for-${ref}`) });
  return { ...w, sending, mail, via, secrets, send: relaySendProvider(w.connector, 'email') };
}

describe('our sending through the relay', () => {
  it("sets a sending domain up at the relay's provider with the domain and its place, for its Sub-account, and answers what the provider said", async () => {
    const w = email();
    w.sending.next.push({ ready: true }, { ready: false, reason: 'The DKIM record is not published yet.' });
    expect(await w.via.domain?.('mail.acme.example', PLACE)).toEqual({ ready: true });
    expect(await w.via.domain?.('mail.acme.example', PLACE)).toEqual({ ready: false, reason: 'The DKIM record is not published yet.' });
    expect(w.sending.asked).toEqual([{ method: 'domain', args: ['mail.acme.example', PLACE] }, { method: 'domain', args: ['mail.acme.example', PLACE] }]);
    expect(w.sent.map((s) => s.call)).toEqual([1, 2].map(() => ({ seam: 'email.sending', method: 'domain', args: ['mail.acme.example', PLACE], subAccountId: 'sub_acme' })));
    for (const s of w.sent) expect(s.id).toMatch(UUID);
    expect(new Set(w.sent.map((s) => s.id)).size).toBe(2);
  });

  it("keeps the secret a Sub-account's notices are signed with out of the protocol: it is the install's own, the seam serves `domain` alone, and a call for the relay's is 404", async () => {
    const w = email();
    expect([...SENDING_SEAM.methods]).toEqual(['domain']);
    expect(SENDING_SEAM.name).toBe('email.sending');
    expect(w.via.signingSecret('ses:sub_acme')).toBe('the-install-s-secret-for-ses:sub_acme');
    expect(w.via.name).toBe('ses');
    expect(relaySending(w.connector, { name: 'mailer', signingSecret: () => 's' }).name).toBe('mailer');
    expect(w.sent).toEqual([]);
    for (const method of ['signingSecret', 'name', 'constructor', 'toString']) {
      const body = JSON.stringify({ seam: 'email.sending', method, args: ['ses:sub_acme'] });
      const response = await w.relay.fetch(new Request(`${RELAY}${RELAY_CALL_PATH}`, { method: 'POST', headers: signRelay(KEY, `by-hand-${method}`, T0, body), body }));
      expect(response.status, method).toBe(404);
    }
    expect(w.sending.asked).toEqual([]);
  });

  it("answers the relay's refusal as not ready with the relay's reason, and no answer as not ready and unreachable; the provider's own error is thrown as it was", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = { status: 403, reason: 'This install may not add sending domains yet.' };
    const w = email({ guard: () => Promise.resolve(refuse) });
    expect(await w.via.domain?.('mail.acme.example', PLACE)).toEqual({ ready: false, reason: 'This install may not add sending domains yet.' });
    expect(w.sending.asked).toEqual([]);
    refuse = null;
    w.state.down = true;
    const down = await w.via.domain?.('mail.acme.example', PLACE);
    expect(down).toMatchObject({ ready: false, unreachable: true });
    expect(down && !down.ready ? down.reason : '').toContain('mail.acme.example');
    w.state.down = false;
    w.state.lose = 1;
    expect(await w.via.domain?.('mail.acme.example', PLACE)).toMatchObject({ ready: false, unreachable: true });
    expect(await w.via.domain?.('mail.acme.example', PLACE)).toEqual({ ready: true });
    expect(w.sending.asked).toHaveLength(2);
    w.sending.next.push(Object.assign(new Error('The provider throttled the request.'), { code: 'Throttling' }));
    const error = await thrown(w.via.domain?.('mail.acme.example', PLACE) ?? Promise.resolve());
    expect(error).not.toBeInstanceOf(RelayRefusal);
    expect(error).not.toBeInstanceOf(RelayUncertain);
    expect({ message: (error as Error).message, code: (error as { code?: unknown }).code }).toEqual({ message: 'The provider throttled the request.', code: 'Throttling' });
  });

  it('leaves `domain` absent when the relay\'s provider sets no domain up, so the DNS check alone decides, and asks the relay nothing', () => {
    const w = email();
    const plain = relaySending(w.connector, { signingSecret: () => 's', domain: false });
    expect(typeof plain.domain).toBe('undefined');
    expect(typeof relaySending(w.connector, { signingSecret: () => 's' }).domain).toBe('function');
    expect(w.sent).toEqual([]);
  });

  it("sends an email as a text is sent: under send.email:<its reference>, kept once it went, `unavailable` with the relay's reason while the relay's balance is empty, not known as `uncertain`, and looked up at the relay's provider", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = { status: 402, reason: "The install's balance cannot cover this email." };
    const w = email({ guard: () => Promise.resolve(refuse) });
    const mail = text({ channel: 'email', to: 'ada@example.com', from: 'hello@mail.acme.example', subject: 'Your clean on Friday', html: '<p>Hi Ada</p>', headers: { 'List-Unsubscribe': '<https://links.example/u/1>' } });
    expect(await w.send.send(mail, may)).toEqual({ status: 'unavailable', reason: "The install's balance cannot cover this email." });
    refuse = null;
    w.state.down = true;
    expect(await w.send.send(mail, may)).toEqual({ status: 'uncertain' });
    expect(await w.send.lookup(mail.ref)).toBeNull();
    w.state.down = false;
    expect(await w.send.lookup(mail.ref)).toBe(false);
    expect(w.mail.taken).toEqual([]);
    w.state.lose = 1;
    expect(await w.send.send(mail, may)).toEqual({ status: 'uncertain' });
    expect(w.mail.taken).toEqual([mail]);
    expect(await w.send.lookup(mail.ref)).toEqual({ providerId: 'SM1' });
    expect(await w.send.send(mail, may)).toEqual({ status: 'sent', providerId: 'SM1' });
    expect(w.mail.taken).toHaveLength(1);
    const sends = w.sent.filter((s) => s.call.method === 'send');
    expect(new Set(sends.map((s) => s.id))).toEqual(new Set([`send.email:${mail.ref}`]));
    expect(sends.map((s) => [s.call.seam, s.call.subAccountId, s.status])).toEqual([['send.email', 'sub_acme', 402], ['send.email', 'sub_acme', null], ['send.email', 'sub_acme', null], ['send.email', 'sub_acme', 200]]);
  });
});
