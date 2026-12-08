// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import { RELAY_CALL_PATH, RelayRefusal, RelayUncertain, createRelay, defineSeam, relayConnector, serve, signRelay, type ConnectorOptions, type RelayCall, type RelayCost, type RelayInstall, type RelayOptions, type SeamOptions } from '@mados/relay';

const RELAY = 'https://relay.test';
const T0 = Date.parse('2026-11-10T12:00:00Z');
const MINUTE = 60_000;

class CarrierError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CarrierError';
    this.code = code;
  }
}

interface Carrier {
  readonly name: string;
  send(to: string, message: { body: string; media?: string[]; meta?: Record<string, unknown> }, options?: { subAccountId?: string }): Promise<{ id: string; segments: number; to: string }>;
  hangUp(callId: string): Promise<void>;
  purge(): Promise<{ purged: true }>;
}
const CARRIER = defineSeam<Carrier>('test.carrier', ['send', 'hangUp']);

function fakeCarrier() {
  const asked: { method: string; args: unknown[] }[] = [];
  let failure: Error | null = null;
  let gate: Promise<void> | null = null;
  const target: Carrier = {
    name: 'fake-carrier',
    async send(...args) {
      asked.push({ method: 'send', args });
      const n = asked.length;
      if (gate) await gate;
      if (failure !== null) throw failure;
      return { id: `SM${n}`, segments: Math.ceil(args[1].body.length / 160), to: args[0] };
    },
    hangUp(...args) {
      asked.push({ method: 'hangUp', args });
      return Promise.resolve();
    },
    purge() {
      asked.push({ method: 'purge', args: [] });
      return Promise.resolve({ purged: true });
    },
  };
  return {
    target,
    asked,
    failWith(error: Error | null) {
      failure = error;
    },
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

const KEY_A = { id: 'rk_a', secret: 'secret-of-install-a' };
const KEY_B = { id: 'rk_b', secret: 'secret-of-install-b' };
const INSTALLS: Record<string, RelayInstall> = {
  rk_a: { id: 'install_a', secrets: [KEY_A.secret] },
  rk_b: { id: 'install_b', secrets: [KEY_B.secret, 'old-secret-of-install-b'] },
};

function world(options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const provider = fakeCarrier();
  const clock = { relay: T0, install: T0 };
  const relay = createRelay({
    installs: (keyId) => Promise.resolve(Object.hasOwn(INSTALLS, keyId) ? (INSTALLS[keyId] ?? null) : null),
    seams: [serve(CARRIER, provider.target)],
    now: () => clock.relay,
    ...options,
  });
  const requests: { url: string; headers: Headers; body: string }[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    requests.push({ url: request.url, headers: new Headers(request.headers), body: await request.clone().text() });
    return relay.fetch(request);
  };
  let nextId: string | undefined;
  const costs: { call: RelayCall; cost: RelayCost }[] = [];
  const connect = (key = KEY_A, over: Partial<ConnectorOptions> = {}, seam: SeamOptions<Carrier> = {}): Carrier =>
    relayConnector({ url: RELAY, key, fetch, now: () => clock.install, onCost: (call, cost) => costs.push({ call, cost }), ...over }).seam(CARRIER, {
      fixed: { name: 'fake-carrier' },
      key: () => nextId,
      subAccount: (_method, args) => (args[2] as { subAccountId?: string } | undefined)?.subAccountId,
      ...seam,
    });
  const raw = (input: { key?: { id: string; secret: string }; id: string; at?: number; body: string; change?: (headers: Record<string, string>) => Record<string, string>; sent?: string; path?: string; method?: string }): Promise<Response> => {
    const signed = signRelay(input.key ?? KEY_A, input.id, input.at ?? clock.install, input.body);
    const headers = input.change ? input.change(signed) : signed;
    const method = input.method ?? 'POST';
    return relay.fetch(new Request(`${RELAY}${input.path ?? RELAY_CALL_PATH}`, { method, headers, ...(method === 'POST' ? { body: input.sent ?? input.body } : {}) }));
  };
  return {
    provider,
    clock,
    requests,
    costs,
    connect,
    raw,
    relay,
    id(id: string | undefined) {
      nextId = id;
    },
  };
}

const without = (headers: Record<string, string>, name: string): Record<string, string> => Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name));

const call = (over: Partial<RelayCall> = {}): string => JSON.stringify({ seam: 'test.carrier', method: 'send', args: ['+15550100', { body: 'Hi Ada' }], ...over });

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('the call answered, and was expected to throw');
}

async function refusedWith(response: Response, status: number): Promise<string> {
  expect(response.status).toBe(status);
  const body = (await response.json()) as { reason?: unknown };
  expect(typeof body.reason, 'a refusal says why').toBe('string');
  return body.reason as string;
}

describe('a call through the relay', () => {
  it("reaches the provider as the seam's own method with its own arguments, and its result comes back", async () => {
    const w = world();
    const via = w.connect();
    const message = { body: 'Hi Ada, your clean is on Friday at 10:00.', media: ['https://files.example/a.png'], meta: { nested: { list: [1, 'two', null, true], empty: {} }, unicode: 'ż – 你好 👋' } };
    const out = await via.send('+15550100', message, { subAccountId: 'sub_acme' });
    expect(w.provider.asked).toEqual([{ method: 'send', args: ['+15550100', message, { subAccountId: 'sub_acme' }] }]);
    expect(out).toEqual({ id: 'SM1', segments: 1, to: '+15550100' });
    expect(via.name).toBe('fake-carrier');
    expect(w.requests).toHaveLength(1);
    expect(new URL(w.requests[0]?.url ?? '').pathname).toBe('/v1/call');
    expect(JSON.parse(w.requests[0]?.body ?? '')).toEqual({ seam: 'test.carrier', method: 'send', args: ['+15550100', message, { subAccountId: 'sub_acme' }], subAccountId: 'sub_acme' });
    expect(w.requests[0]?.headers.get('relay-key')).toBe('rk_a');
    expect(JSON.stringify([w.requests[0]?.body, [...(w.requests[0]?.headers ?? [])]])).not.toContain(KEY_A.secret);
  });

  it('comes back with what it cost, which the install is told with the call', async () => {
    const seen: { install: string; call: RelayCall }[] = [];
    const w = world({
      price: (install, relayCall, value) => {
        seen.push({ install: install.id, call: relayCall });
        return { micros: 7_900 * (value as { segments: number }).segments, currency: 'USD' };
      },
    });
    const via = w.connect();
    await via.send('+15550100', { body: 'x'.repeat(161) }, { subAccountId: 'sub_acme' });
    expect(w.costs).toEqual([{ call: { seam: 'test.carrier', method: 'send', args: ['+15550100', { body: 'x'.repeat(161) }, { subAccountId: 'sub_acme' }], subAccountId: 'sub_acme' }, cost: { micros: 15_800, currency: 'USD' } }]);
    expect(seen).toEqual([{ install: 'install_a', call: w.costs[0]?.call }]);
  });

  it('made again under the same id asks the provider once and answers what it answered', async () => {
    const w = world({ price: () => ({ micros: 7_900, currency: 'USD' }) });
    const via = w.connect();
    w.id('send:msg_1');
    const first = await via.send('+15550100', { body: 'Hi Ada' });
    const second = await via.send('+15550100', { body: 'Hi Ada' });
    const third = await via.send('+15550100', { body: 'Hi Ada' });
    expect(w.provider.asked).toHaveLength(1);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    w.id('send:msg_2');
    expect(await via.send('+15550100', { body: 'Hi Ada' })).toEqual({ id: 'SM2', segments: 1, to: '+15550100' });
    expect(w.provider.asked).toHaveLength(2);
    w.id(undefined);
    await via.send('+15550100', { body: 'Hi Ada' });
    await via.send('+15550100', { body: 'Hi Ada' });
    expect(w.provider.asked).toHaveLength(4);
    expect(new Set(w.requests.map((r) => r.headers.get('webhook-id'))).size).toBe(4);
  });

  it("answers the provider's own error with its name, message and code, and the install throws it", async () => {
    const w = world();
    w.provider.failWith(new CarrierError('30007', 'The carrier filtered this message.'));
    const error = await thrown(w.connect().send('+15550100', { body: 'Hi Ada' }));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RelayRefusal);
    expect(error).not.toBeInstanceOf(RelayUncertain);
    expect({ name: (error as Error).name, message: (error as Error).message, code: (error as { code?: unknown }).code }).toEqual({ name: 'CarrierError', message: 'The carrier filtered this message.', code: '30007' });
    const revived = await thrown(w.connect(KEY_A, {}, { revive: (failure) => new CarrierError(failure.code ?? 'unknown', failure.message) }).send('+15550100', { body: 'Hi Ada' }));
    expect(revived).toBeInstanceOf(CarrierError);
    expect((revived as CarrierError).code).toBe('30007');
    const answered = await w.raw({ id: 'by-hand', body: call() });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ ok: false, error: { name: 'CarrierError', message: 'The carrier filtered this message.', code: '30007' } });
  });

  it("keeps the provider's error under the call's id too: made again, the provider is not asked again", async () => {
    const w = world();
    const via = w.connect();
    w.id('send:msg_1');
    w.provider.failWith(new CarrierError('30007', 'The carrier filtered this message.'));
    await thrown(via.send('+15550100', { body: 'Hi Ada' }));
    w.provider.failWith(null);
    const again = await thrown(via.send('+15550100', { body: 'Hi Ada' }));
    expect((again as { code?: unknown }).code).toBe('30007');
    expect(w.provider.asked).toHaveLength(1);
  });
});

describe('a call the relay refuses runs nothing', () => {
  async function thenRuns(w: ReturnType<typeof world>, id: string): Promise<void> {
    expect(w.provider.asked, 'the refused request reached the provider').toEqual([]);
    const ok = await w.raw({ id, body: call() });
    expect(ok.status).toBe(200);
    expect(w.provider.asked).toHaveLength(1);
  }

  it('a wrong secret is 401, and the install hears a refusal', async () => {
    const w = world();
    w.id('send:msg_1');
    const error = await thrown(w.connect({ id: 'rk_a', secret: 'not-the-secret' }).send('+15550100', { body: 'Hi Ada' }));
    expect(error).toBeInstanceOf(RelayRefusal);
    expect((error as RelayRefusal).status).toBe(401);
    await thenRuns(w, 'send:msg_1');
  });

  it('a body changed after it was signed is 401', async () => {
    const w = world();
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), sent: call({ args: ['+15550199', { body: 'Hi Ada' }] }) }), 401);
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), sent: `${call()} ` }), 401);
    await thenRuns(w, 'send:msg_1');
  });

  it("a time more than 5 minutes from the relay's clock is 401, either way; one inside it runs", async () => {
    const w = world();
    await refusedWith(await w.raw({ id: 'send:msg_1', at: T0 - 5 * MINUTE - 1_000, body: call() }), 401);
    await refusedWith(await w.raw({ id: 'send:msg_1', at: T0 + 5 * MINUTE + 1_000, body: call() }), 401);
    w.clock.install = T0 - 6 * MINUTE;
    w.id('send:msg_1');
    const error = await thrown(w.connect().send('+15550100', { body: 'Hi Ada' }));
    expect(error).toBeInstanceOf(RelayRefusal);
    expect((error as RelayRefusal).status).toBe(401);
    expect(w.provider.asked).toEqual([]);
    w.clock.install = T0;
    const kept = signRelay(KEY_A, 'send:msg_2', T0, call());
    const send = () => w.relay.fetch(new Request(`${RELAY}/v1/call`, { method: 'POST', headers: kept, body: call() }));
    w.clock.relay = T0 + 6 * MINUTE;
    await refusedWith(await send(), 401);
    expect(w.provider.asked).toEqual([]);
    w.clock.relay = T0 + 4 * MINUTE;
    expect((await send()).status).toBe(200);
    expect(w.provider.asked).toHaveLength(1);
  });

  it('an unknown relay key, or none, is 401', async () => {
    const w = world();
    w.id('send:msg_1');
    const error = await thrown(w.connect({ id: 'rk_nobody', secret: KEY_A.secret }).send('+15550100', { body: 'Hi Ada' }));
    expect(error).toBeInstanceOf(RelayRefusal);
    expect((error as RelayRefusal).status).toBe(401);
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), change: (signed) => without(signed, 'relay-key') }), 401);
    for (const id of ['__proto__', 'constructor', 'toString']) await refusedWith(await w.raw({ key: { id, secret: KEY_A.secret }, id: 'send:msg_1', body: call() }), 401);
    await thenRuns(w, 'send:msg_1');
  });

  it('a method the seam does not serve, or a seam the relay does not serve, is 404', async () => {
    const w = world();
    expect(await refusedWith(await w.raw({ id: 'c1', body: call({ method: 'purge', args: [] }) }), 404)).toContain('test.carrier.purge');
    await refusedWith(await w.raw({ id: 'c2', body: call({ seam: 'test.bank', method: 'send' }) }), 404);
    await refusedWith(await w.raw({ id: 'c3', body: call({ method: 'name', args: [] }) }), 404);
    const stray = relayConnector({ url: RELAY, key: KEY_A, fetch: (request) => w.relay.fetch(request), now: () => w.clock.install }).seam(defineSeam<Carrier>('test.carrier', ['purge']));
    const error = await thrown(stray.purge());
    expect(error).toBeInstanceOf(RelayRefusal);
    expect((error as RelayRefusal).status).toBe(404);
    await thenRuns(w, 'c1');
  });

  it('a signed body that is not a call is 400', async () => {
    const w = world();
    for (const body of ['', 'not json', 'null', '[]', '"send"', JSON.stringify({ seam: 'test.carrier', method: 'send' }), JSON.stringify({ seam: 'test.carrier', method: 'send', args: { 0: '+15550100' } }), JSON.stringify({ seam: 'test.carrier', method: 7, args: [] }), call({ subAccountId: 7 as unknown as string })]) {
      await refusedWith(await w.raw({ id: 'send:msg_1', body }), 400);
    }
    await thenRuns(w, 'send:msg_1');
  });

  it('only POST /v1/call takes calls', async () => {
    const w = world();
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), path: '/v1/calls' }), 404);
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), path: '/' }), 404);
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), method: 'GET' }), 404);
    await thenRuns(w, 'send:msg_1');
  });

  it("what the guard refuses (no balance: 402; a limit or a suspension: 403) runs nothing, and the install hears the relay's reason", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = { status: 402, reason: "The install's balance cannot cover this call." };
    const guarded: { install: string; call: RelayCall }[] = [];
    const w = world({
      guard: (install, relayCall) => {
        guarded.push({ install: install.id, call: relayCall });
        return Promise.resolve(refuse);
      },
    });
    const via = w.connect();
    w.id('send:msg_1');
    const broke = await thrown(via.send('+15550100', { body: 'Hi Ada' }, { subAccountId: 'sub_acme' }));
    expect(broke).toBeInstanceOf(RelayRefusal);
    expect({ status: (broke as RelayRefusal).status, message: (broke as RelayRefusal).message }).toEqual({ status: 402, message: "The install's balance cannot cover this call." });
    refuse = { status: 403, reason: 'This install is suspended.' };
    const suspended = await thrown(via.send('+15550100', { body: 'Hi Ada' }, { subAccountId: 'sub_acme' }));
    expect({ status: (suspended as RelayRefusal).status, message: (suspended as RelayRefusal).message }).toEqual({ status: 403, message: 'This install is suspended.' });
    expect(w.provider.asked).toEqual([]);
    expect(w.costs).toEqual([]);
    expect(guarded[0]).toEqual({ install: 'install_a', call: { seam: 'test.carrier', method: 'send', args: ['+15550100', { body: 'Hi Ada' }, { subAccountId: 'sub_acme' }], subAccountId: 'sub_acme' } });
    refuse = null;
    expect(await via.send('+15550100', { body: 'Hi Ada' }, { subAccountId: 'sub_acme' })).toMatchObject({ id: 'SM1' });
    expect(w.provider.asked).toHaveLength(1);
    refuse = { status: 402, reason: 'No balance.' };
    w.id('send:msg_2');
    const mapped = await thrown(w.connect(KEY_A, {}, { refused: (refusal) => new CarrierError(`relay-${refusal.status}`, refusal.message) }).send('+15550100', { body: 'Hi Ada' }));
    expect(mapped).toBeInstanceOf(CarrierError);
    expect((mapped as CarrierError).code).toBe('relay-402');
  });
});

describe('whether a call ran is not known', () => {
  it('no answer from the relay is RelayUncertain, never a refusal', async () => {
    const w = world();
    const down = w.connect(KEY_A, { fetch: () => Promise.reject(new TypeError('fetch failed')) });
    const error = await thrown(down.send('+15550100', { body: 'Hi Ada' }));
    expect(error).toBeInstanceOf(RelayUncertain);
    expect(error).not.toBeInstanceOf(RelayRefusal);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
    const cut = w.connect(KEY_A, { fetch: () => Promise.resolve(new Response(new ReadableStream({ start: (c) => c.error(new Error('socket hang up')) }), { status: 200 })) });
    expect(await thrown(cut.send('+15550100', { body: 'Hi Ada' }))).toBeInstanceOf(RelayUncertain);
    const mapped = w.connect(KEY_A, { fetch: () => Promise.reject(new TypeError('fetch failed')) }, { uncertain: (e) => new CarrierError('timeout', e.message) });
    expect(((await thrown(mapped.send('+15550100', { body: 'Hi Ada' }))) as CarrierError).code).toBe('timeout');
  });

  it('an answer that is not the relay\'s is RelayUncertain, whatever its status', async () => {
    const w = world();
    const answers: [string, Response][] = [
      ['a 200 that is a web page', new Response('<html>Welcome</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
      ['a 200 with JSON that is no answer', Response.json({ status: 'ok' })],
      ['a 200 whose ok is not true or false', Response.json({ ok: 'true', value: { id: 'SM1' } })],
      ['a 200 with nothing', new Response('', { status: 200 })],
      ["a proxy's 502", new Response('<html>502 Bad Gateway</html>', { status: 502 })],
      ['a 500 that gives a reason', Response.json({ reason: 'The relay broke.' }, { status: 500 })],
      ['a 503 that carries an answer', Response.json({ ok: true, value: { id: 'SM1' }, cost: null }, { status: 503 })],
      ["a firewall's 403 page", new Response('<html>Forbidden</html>', { status: 403 })],
      ['a 404 with JSON and no reason', Response.json({ error: 'not found' }, { status: 404 })],
      ['a 429 with nothing', new Response(null, { status: 429 })],
    ];
    for (const [what, response] of answers) {
      const error = await thrown(w.connect(KEY_A, { fetch: () => Promise.resolve(response) }).send('+15550100', { body: 'Hi Ada' }));
      expect(error, what).toBeInstanceOf(RelayUncertain);
      expect(error, what).not.toBeInstanceOf(RelayRefusal);
    }
  });

  it('an earlier call under the same id that has not finished is 409 and RelayUncertain; once it finishes, calling again answers what it answered', async () => {
    const w = world();
    const via = w.connect();
    w.id('send:msg_1');
    const release = w.provider.hold();
    const first = via.send('+15550100', { body: 'Hi Ada' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.provider.asked).toHaveLength(1);
    const meanwhile = await thrown(via.send('+15550100', { body: 'Hi Ada' }));
    expect(meanwhile).toBeInstanceOf(RelayUncertain);
    expect(meanwhile).not.toBeInstanceOf(RelayRefusal);
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call() }), 409);
    release();
    const answer = await first;
    expect(await via.send('+15550100', { body: 'Hi Ada' })).toEqual(answer);
    expect(w.provider.asked).toHaveLength(1);
  });

  it('a call that ran and whose answer was lost is found out by calling again under the same id: the provider is asked once', async () => {
    const w = world({ price: () => ({ micros: 7_900, currency: 'USD' }) });
    let lose = true;
    const via = w.connect(KEY_A, {
      fetch: async (request) => {
        const response = await w.relay.fetch(request);
        if (!lose) return response;
        lose = false;
        throw new TypeError('fetch failed: the connection closed');
      },
    });
    w.id('send:msg_1');
    expect(await thrown(via.send('+15550100', { body: 'Hi Ada' }))).toBeInstanceOf(RelayUncertain);
    expect(w.provider.asked).toHaveLength(1);
    expect(w.costs).toEqual([]);
    expect(await via.send('+15550100', { body: 'Hi Ada' })).toEqual({ id: 'SM1', segments: 1, to: '+15550100' });
    expect(w.provider.asked).toHaveLength(1);
    expect(w.costs.map((c) => c.cost)).toEqual([{ micros: 7_900, currency: 'USD' }]);
  });
});

describe('attacks on the signature', () => {
  it('a signature made for one id does not carry another id', async () => {
    const w = world();
    await refusedWith(await w.raw({ id: 'send:msg_1', body: call(), change: (h) => ({ ...h, 'webhook-id': 'send:msg_2' }) }), 401);
    expect(w.provider.asked).toEqual([]);
  });

  it('a signature made at one time does not carry another time', async () => {
    const w = world();
    const stale = T0 - 20 * MINUTE;
    await refusedWith(await w.raw({ id: 'send:msg_1', at: stale, body: call(), change: (h) => ({ ...h, 'webhook-timestamp': String(Math.floor(T0 / 1000)) }) }), 401);
    expect(w.provider.asked).toEqual([]);
  });

  it("one install's secret does not sign for another install's key", async () => {
    const w = world();
    await refusedWith(await w.raw({ key: { id: 'rk_a', secret: KEY_B.secret }, id: 'send:msg_1', body: call() }), 401);
    await refusedWith(await w.raw({ key: { id: 'rk_b', secret: KEY_A.secret }, id: 'send:msg_1', body: call() }), 401);
    expect(w.provider.asked).toEqual([]);
  });

  it("a rotated key's old secret still signs while the relay keeps it", async () => {
    const w = world();
    expect((await w.raw({ key: { id: 'rk_b', secret: 'old-secret-of-install-b' }, id: 'send:msg_1', body: call() })).status).toBe(200);
    expect((await w.raw({ key: KEY_B, id: 'send:msg_2', body: call() })).status).toBe(200);
  });

  it('a missing, empty, wrongly labelled or wrongly sized signature, id or time is 401', async () => {
    const w = world();
    const changes: [string, (h: Record<string, string>) => Record<string, string>][] = [
      ['no signature', (h) => without(h, 'webhook-signature')],
      ['an empty signature', (h) => ({ ...h, 'webhook-signature': '' })],
      ['a signature with no label', (h) => ({ ...h, 'webhook-signature': (h['webhook-signature'] ?? '').slice(3) })],
      ['a v2 signature', (h) => ({ ...h, 'webhook-signature': `v2,${(h['webhook-signature'] ?? '').slice(3)}` })],
      ['the label alone', (h) => ({ ...h, 'webhook-signature': 'v1,' })],
      ['a signature cut short', (h) => ({ ...h, 'webhook-signature': (h['webhook-signature'] ?? '').slice(0, 20) })],
      ['a signature in hex', (h) => ({ ...h, 'webhook-signature': `v1,${Buffer.from((h['webhook-signature'] ?? '').slice(3), 'base64').toString('hex')}` })],
      ['no id', (h) => without(h, 'webhook-id')],
      ['no time', (h) => without(h, 'webhook-timestamp')],
      ['a time that is not a number', (h) => ({ ...h, 'webhook-timestamp': 'now' })],
      ['a time in milliseconds', (h) => ({ ...h, 'webhook-timestamp': String(T0) })],
      ['a negative time', (h) => ({ ...h, 'webhook-timestamp': `-${h['webhook-timestamp'] ?? ''}` })],
    ];
    for (const [what, change] of changes) {
      const response = await w.raw({ id: 'send:msg_1', body: call(), change });
      expect(response.status, what).toBe(401);
    }
    expect(w.provider.asked).toEqual([]);
  });
});

describe('attacks on the method name', () => {
  it('a name every object has is no method of a seam: 404, nothing run', async () => {
    const w = world();
    for (const method of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', '__defineGetter__', 'isPrototypeOf', 'then', '']) {
      const response = await w.raw({ id: `m:${method}`, body: call({ method, args: ['send'] }) });
      expect(response.status, method).toBe(404);
    }
    for (const seam of ['__proto__', 'constructor', 'toString', '']) {
      const response = await w.raw({ id: `s:${seam}`, body: call({ seam }) });
      expect(response.status, seam).toBe(404);
    }
    expect(w.provider.asked).toEqual([]);
  });
});

describe('two installs', () => {
  it('using the same id are two calls: each runs once and each gets its own answer', async () => {
    const w = world();
    const a = w.connect(KEY_A);
    const b = w.connect(KEY_B);
    w.id('send:msg_1');
    const forA = await a.send('+15550100', { body: 'From A' });
    const forB = await b.send('+15550199', { body: 'From B' });
    expect(w.provider.asked.map((x) => x.args[0])).toEqual(['+15550100', '+15550199']);
    expect(forA).toMatchObject({ id: 'SM1', to: '+15550100' });
    expect(forB).toMatchObject({ id: 'SM2', to: '+15550199' });
    expect(await a.send('+15550100', { body: 'From A' })).toEqual(forA);
    expect(await b.send('+15550199', { body: 'From B' })).toEqual(forB);
    expect(w.provider.asked).toHaveLength(2);
  });

  it('whose ids and call ids run together the same way stay apart', async () => {
    const provider = fakeCarrier();
    const installs: Record<string, RelayInstall> = { one: { id: 'ab', secrets: ['s1'] }, two: { id: 'a', secrets: ['s2'] } };
    const relay = createRelay({ installs: (k) => Promise.resolve(installs[k] ?? null), seams: [serve(CARRIER, provider.target)], now: () => T0 });
    const send = (key: { id: string; secret: string }, id: string, to: string) => {
      const body = call({ args: [to, { body: 'Hi' }] });
      return relay.fetch(new Request(`${RELAY}/v1/call`, { method: 'POST', headers: signRelay(key, id, T0, body), body }));
    };
    const first = (await (await send({ id: 'one', secret: 's1' }, 'c', '+15550100')).json()) as { value: { to: string } };
    const second = (await (await send({ id: 'two', secret: 's2' }, 'bc', '+15550199')).json()) as { value: { to: string } };
    expect([first.value.to, second.value.to]).toEqual(['+15550100', '+15550199']);
    expect(provider.asked).toHaveLength(2);
  });
});

describe('an id used again for another call', () => {
  it('never reaches the provider a second time', async () => {
    const w = world();
    const via = w.connect();
    w.id('send:msg_1');
    await via.send('+15550100', { body: 'Hi Ada' });
    await via.send('+15550199', { body: 'Hi Bob, your invoice is overdue.' }).catch(() => undefined);
    expect(w.provider.asked).toHaveLength(1);
  });

  it("regression: a different call under a used id is refused, never answered with the first call's result, and the first call's own repeat still is", async () => {
    const w = world();
    const via = w.connect();
    w.id('send:msg_1');
    const toAda = await via.send('+15550100', { body: 'Hi Ada' });
    const toBob = await thrown(via.send('+15550199', { body: 'Hi Bob, your invoice is overdue.' }));
    expect(toBob).toBeInstanceOf(RelayRefusal);
    expect((toBob as RelayRefusal).status).toBeGreaterThanOrEqual(400);
    expect((toBob as RelayRefusal).status).toBeLessThan(500);
    expect(w.provider.asked).toHaveLength(1);
    expect(await thrown(via.hangUp('CA1'))).toBeInstanceOf(RelayRefusal);
    expect(await via.send('+15550100', { body: 'Hi Ada' })).toEqual(toAda);
    expect(w.provider.asked).toHaveLength(1);
  });
});

describe('a call made again when the guard now refuses', () => {
  it('regression: the repeat of a call that ran is answered with what it answered, even once the balance it used up is gone', async () => {
    let balance = 7_900;
    const w = world({
      guard: () => Promise.resolve(balance <= 0 ? { status: 402 as const, reason: "The install's balance cannot cover this call." } : null),
      price: () => {
        balance -= 7_900;
        return { micros: 7_900, currency: 'USD' };
      },
    });
    let lose = true;
    const via = w.connect(KEY_A, {
      fetch: async (request) => {
        const response = await w.relay.fetch(request);
        if (!lose) return response;
        lose = false;
        throw new TypeError('fetch failed: the connection closed');
      },
    });
    w.id('send:msg_1');
    expect(await thrown(via.send('+15550100', { body: 'Hi Ada' }))).toBeInstanceOf(RelayUncertain);
    expect(w.provider.asked).toHaveLength(1);
    expect(await via.send('+15550100', { body: 'Hi Ada' })).toEqual({ id: 'SM1', segments: 1, to: '+15550100' });
    expect(w.provider.asked).toHaveLength(1);
    w.id('send:msg_2');
    const refused = await thrown(via.send('+15550199', { body: 'Hi Bob' }));
    expect(refused).toBeInstanceOf(RelayRefusal);
    expect((refused as RelayRefusal).status).toBe(402);
    expect(w.provider.asked).toHaveLength(1);
    balance = 7_900;
    expect(await via.send('+15550199', { body: 'Hi Bob' })).toMatchObject({ id: 'SM2', to: '+15550199' });
    expect(w.provider.asked).toHaveLength(2);
  });
});

describe("the relay's address", () => {
  it('takes calls at /v1/call under it', async () => {
    const seen: string[] = [];
    const via = relayConnector({ url: 'https://relay.test', key: KEY_A, fetch: (request) => (seen.push(request.url), Promise.resolve(Response.json({ ok: true, value: null, cost: null }))) }).seam(CARRIER);
    await via.hangUp('CA1');
    const slash = relayConnector({ url: 'https://relay.test/', key: KEY_A, fetch: (request) => (seen.push(request.url), Promise.resolve(Response.json({ ok: true, value: null, cost: null }))) }).seam(CARRIER);
    await slash.hangUp('CA1');
    expect(seen).toEqual(['https://relay.test/v1/call', 'https://relay.test/v1/call']);
  });

  it("regression: a relay whose address has a path is called at /v1/call under that path, with or without a slash at its end", async () => {
    const seen: string[] = [];
    const via = relayConnector({ url: 'https://example.com/relay', key: KEY_A, fetch: (request) => (seen.push(request.url), Promise.resolve(Response.json({ ok: true, value: null, cost: null }))) }).seam(CARRIER);
    await via.hangUp('CA1');
    const slash = relayConnector({ url: 'https://example.com/relay/', key: KEY_A, fetch: (request) => (seen.push(request.url), Promise.resolve(Response.json({ ok: true, value: null, cost: null }))) }).seam(CARRIER);
    await slash.hangUp('CA1');
    expect(seen).toEqual(['https://example.com/relay/v1/call', 'https://example.com/relay/v1/call']);
  });
});
