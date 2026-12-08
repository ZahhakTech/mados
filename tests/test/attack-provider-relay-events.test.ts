// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it, vi } from 'vitest';
import { RELAY_CALL_PATH, RELAY_EVENT_PATH, RELAY_LIVE_WAIT_MS, RelayRefusal, RelayUncertain, createRelay, defineSeam, memoryTaken, relayConnector, relayEvents, serve, signRelay, type RelayAnswer, type RelayCall, type RelayInstall, type RelayOptions } from '@mados/relay';

const RELAY = 'https://relay.test';
const HOOKS = 'https://hooks.install-a.test';
const T0 = Date.parse('2026-11-10T12:00:00Z');
const MINUTE = 60_000;

const KEY_A = { id: 'rk_a', secret: 'secret-of-install-a' };
const KEY_B = { id: 'rk_b', secret: 'secret-of-install-b' };

const PHONE = 'phone.events.receive';
const TEXTS = 'conversations.events.receive';

const RINGING = JSON.stringify({ provider: 'carrier', connection: 'AC_acme', payload: '{"type":"call.ringing","id":"evt_1","call":"CA1","from":"+15550100","to":"+12025550123"}', signature: 'sig' });
const NEXT = { data: { instructions: '<Dial>+15550177</Dial>' } };
const FALLBACK = { data: { instructions: '<Say>We cannot take your call right now. Please try again later.</Say><Hangup/>' } };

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

const without = (headers: Record<string, string>, name: string): Record<string, string> => Object.fromEntries(Object.entries(headers).filter(([key]) => key !== name));

function world(options: { key?: { id: string; secret: string }; liveWaitMs?: number } = {}) {
  const key = options.key ?? KEY_A;
  const clock = { relay: T0, install: T0 };
  const taken: { tool: string; body: string }[] = [];
  let answer: (tool: string, body: string) => Response | Promise<Response> = () => Response.json({ data: { applied: true } });
  const receiver = (tool: string) => async (body: string) => {
    taken.push({ tool, body });
    return answer(tool, body);
  };
  const route = relayEvents({ key, receivers: { [PHONE]: receiver(PHONE), [TEXTS]: receiver(TEXTS) }, taken: memoryTaken(), now: () => clock.install });
  const liveFailures: { to: string; why: string }[] = [];
  const requests: { url: string; method: string; headers: Headers; body: string; signal: AbortSignal }[] = [];
  let reach: (request: Request) => Promise<Response> = route;
  const relay = createRelay({
    installs: () => Promise.resolve(null),
    seams: [],
    now: () => clock.relay,
    onLiveFailure: (_install, failed, why) => liveFailures.push({ to: failed.to, why }),
    fetch: async (request) => {
      requests.push({ url: request.url, method: request.method, headers: new Headers(request.headers), body: await request.clone().text(), signal: request.signal });
      return reach(request);
    },
    ...(options.liveWaitMs === undefined ? {} : { liveWaitMs: options.liveWaitMs }),
  });
  const raw = (input: { key?: { id: string; secret: string }; id: string; at?: number; body: string; change?: (headers: Record<string, string>) => Record<string, string>; sent?: string }): Promise<Response> => {
    const signed = signRelay(input.key ?? KEY_A, input.id, input.at ?? clock.relay, input.body);
    return route(new Request(`${HOOKS}${RELAY_EVENT_PATH}`, { method: 'POST', headers: input.change ? input.change(signed) : signed, body: input.sent ?? input.body }));
  };
  return {
    clock,
    taken,
    requests,
    liveFailures,
    relay,
    route,
    raw,
    answers(next: typeof answer) {
      answer = next;
    },
    reaches(next: typeof reach) {
      reach = next;
    },
  };
}

const event = (over: { to?: unknown; body?: unknown } = {}): string => JSON.stringify({ to: PHONE, body: RINGING, ...over });

describe('an event from the relay', () => {
  it("reaches the tool it names with its body, and the tool's own status and body come back", async () => {
    const w = world();
    w.answers(() => Response.json(NEXT));
    const response = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(NEXT);
    expect(w.taken).toEqual([{ tool: PHONE, body: RINGING }]);
    expect(w.requests).toHaveLength(1);
    const sent = w.requests[0];
    expect([sent?.method, sent?.url]).toEqual(['POST', `${HOOKS}/relay/v1/event`]);
    expect(JSON.parse(sent?.body ?? '')).toEqual({ to: PHONE, body: RINGING });
    expect(sent?.headers.get('relay-key')).toBe('rk_a');
    expect(sent?.headers.get('webhook-id')).toBe('evt_1');
    expect(sent?.headers.get('webhook-timestamp')).toBe(String(Math.floor(T0 / 1000)));
    expect(JSON.stringify([sent?.body, [...(sent?.headers ?? [])]])).not.toContain(KEY_A.secret);

    const invalid = { error: { code: 'invalid_input', message: 'The payload is not a text.', fields: [{ field: 'payload', message: 'not a text' }] } };
    w.answers(() => Response.json(invalid, { status: 422 }));
    const text = JSON.stringify({ provider: 'twilio', payload: '{"MessageSid":"SM1","From":"+15550100","To":"+12025550123","Body":"ż – 你好 👋"}', signature: 'sig' });
    const refused = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text }, { id: 'evt_2' });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual(invalid);
    expect(w.taken[1]).toEqual({ tool: TEXTS, body: text });
  });

  it("is posted to /relay/v1/event under the install's hook base, a path it has included, under the id the relay gives it", async () => {
    const w = world();
    for (const base of ['https://hooks.install-a.test', 'https://hooks.install-a.test/', 'https://install-a.test/hooks', 'https://install-a.test/hooks//']) {
      await w.relay.event({ url: base, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1' });
    }
    expect(w.requests.map((r) => r.url)).toEqual(['https://hooks.install-a.test/relay/v1/event', 'https://hooks.install-a.test/relay/v1/event', 'https://install-a.test/hooks/relay/v1/event', 'https://install-a.test/hooks/relay/v1/event']);
    expect(new Set(w.requests.map((r) => r.headers.get('webhook-id')))).toEqual(new Set(['evt_1']));
    await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING });
    await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING });
    const ids = w.requests.slice(4).map((r) => r.headers.get('webhook-id') ?? '');
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) expect(id.length).toBeGreaterThan(8);
  });
});

describe('an event the install refuses reaches no tool', () => {
  async function thenTaken(w: ReturnType<typeof world>, id: string): Promise<void> {
    expect(w.taken, 'the refused event reached a tool').toEqual([]);
    expect((await w.raw({ id, body: event() })).status).toBe(200);
    expect(w.taken).toHaveLength(1);
  }

  it('a wrong secret is 401', async () => {
    const w = world();
    await refusedWith(await w.raw({ key: { id: 'rk_a', secret: 'not-the-secret' }, id: 'evt_1', body: event() }), 401);
    const answered = await w.relay.event({ url: HOOKS, key: { id: 'rk_a', secret: 'an-old-secret' } }, { to: PHONE, body: RINGING }, { id: 'evt_1' });
    await refusedWith(answered, 401);
    await thenTaken(w, 'evt_1');
  });

  it('a body changed after it was signed is 401', async () => {
    const w = world();
    await refusedWith(await w.raw({ id: 'evt_1', body: event(), sent: event({ to: TEXTS }) }), 401);
    await refusedWith(await w.raw({ id: 'evt_1', body: event(), sent: event({ body: RINGING.replace('+15550100', '+15550199') }) }), 401);
    await refusedWith(await w.raw({ id: 'evt_1', body: event(), sent: `${event()} ` }), 401);
    await thenTaken(w, 'evt_1');
  });

  it("a time more than 5 minutes from the install's clock is 401, either way; one inside it is taken", async () => {
    const w = world();
    await refusedWith(await w.raw({ id: 'evt_1', at: T0 - 5 * MINUTE - 1_000, body: event() }), 401);
    await refusedWith(await w.raw({ id: 'evt_1', at: T0 + 5 * MINUTE + 1_000, body: event() }), 401);
    w.clock.relay = T0 + 6 * MINUTE;
    await refusedWith(await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1' }), 401);
    expect(w.taken).toEqual([]);
    w.clock.relay = T0 + 4 * MINUTE;
    expect((await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1' })).status).toBe(200);
    expect(w.taken).toHaveLength(1);
  });

  it("a relay key that is not the install's, or none, is 401, whatever signs it", async () => {
    const w = world();
    await refusedWith(await w.raw({ key: { id: 'rk_other', secret: KEY_A.secret }, id: 'evt_1', body: event() }), 401);
    await refusedWith(await w.raw({ id: 'evt_1', body: event(), change: (signed) => without(signed, 'relay-key') }), 401);
    for (const id of ['', '__proto__', 'constructor', 'toString']) await refusedWith(await w.raw({ key: { id, secret: KEY_A.secret }, id: 'evt_1', body: event() }), 401);
    await thenTaken(w, 'evt_1');
  });

  it('a missing, empty, wrongly labelled or wrongly sized signature, id or time is 401', async () => {
    const w = world();
    const changes: [string, (h: Record<string, string>) => Record<string, string>][] = [
      ['no signature', (h) => without(h, 'webhook-signature')],
      ['an empty signature', (h) => ({ ...h, 'webhook-signature': '' })],
      ['a signature with no label', (h) => ({ ...h, 'webhook-signature': (h['webhook-signature'] ?? '').slice(3) })],
      ['the label alone', (h) => ({ ...h, 'webhook-signature': 'v1,' })],
      ['a signature cut short', (h) => ({ ...h, 'webhook-signature': (h['webhook-signature'] ?? '').slice(0, 20) })],
      ['no id', (h) => without(h, 'webhook-id')],
      ['another id', (h) => ({ ...h, 'webhook-id': 'evt_2' })],
      ['no time', (h) => without(h, 'webhook-timestamp')],
      ['another time', (h) => ({ ...h, 'webhook-timestamp': String(Math.floor(T0 / 1000) + 1) })],
      ['a time in milliseconds', (h) => ({ ...h, 'webhook-timestamp': String(T0) })],
    ];
    for (const [what, change] of changes) {
      const response = await w.raw({ id: 'evt_1', body: event(), change });
      expect(response.status, what).toBe(401);
    }
    await thenTaken(w, 'evt_1');
  });

  it('a signed body that is no event is 400', async () => {
    const w = world();
    const bodies = [
      '',
      'not json',
      'null',
      '[]',
      '"phone.events.receive"',
      JSON.stringify({ to: PHONE }),
      JSON.stringify({ body: RINGING }),
      event({ to: 7 }),
      event({ to: [PHONE] }),
      event({ to: null }),
      event({ body: JSON.parse(RINGING) as unknown }),
      event({ body: null }),
      event({ body: 7 }),
    ];
    for (const body of bodies) await refusedWith(await w.raw({ id: 'evt_1', body }), 400);
    await thenTaken(w, 'evt_1');
  });

  it('a tool the install does not have is 404, with the name it was given', async () => {
    const w = world();
    const names = ['contacts.create', 'wallet.top-ups.create', 'phone-numbers.buy', 'calls.start', 'conversations.send', 'accounts.keys.create', 'tools.call', 'phone.events.receive ', ' phone.events.receive', 'PHONE.EVENTS.RECEIVE', 'phone.events', 'phone.events.receive.x', 'phone/events/receive', ''];
    for (const [n, to] of names.entries()) {
      const reason = await refusedWith(await w.raw({ id: `evt_no_${n}`, body: event({ to }) }), 404);
      expect(reason, to).toContain(to);
    }
    await refusedWith(await w.relay.event({ url: HOOKS, key: KEY_A }, { to: 'contacts.create', body: '{"firstName":"Mallory"}' }, { id: 'evt_x' }), 404);
    await thenTaken(w, 'evt_1');
  });

  it('nothing is said about the event before its signature holds: unsigned, a body that is no event and a tool that does not exist are 401 too', async () => {
    const w = world();
    const unsigned = (h: Record<string, string>) => ({ ...h, 'webhook-signature': 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
    expect((await w.raw({ id: 'evt_1', body: 'not json', change: unsigned })).status).toBe(401);
    expect((await w.raw({ id: 'evt_1', body: event({ to: 'contacts.create' }), change: unsigned })).status).toBe(401);
    expect((await w.raw({ id: 'evt_1', body: event({ to: PHONE }), change: unsigned })).status).toBe(401);
    expect(w.taken).toEqual([]);
  });
});

describe('a live event', () => {
  const live = (seen: { fallbacks: number }) => ({
    live: {
      fallback: () => {
        seen.fallbacks++;
        return Response.json(FALLBACK);
      },
    },
  });
  const within = <T>(promise: Promise<T>, ms: number): Promise<T | 'waiting'> => Promise.race([promise, new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), ms))]);

  it("answered within the wait: the install's answer goes straight back, and no fallback is made", async () => {
    const w = world({ liveWaitMs: 2_000 });
    const seen = { fallbacks: 0 };
    w.answers(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json(NEXT);
    });
    const response = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1', ...live(seen) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(NEXT);
    expect(seen.fallbacks).toBe(0);
    expect(w.requests).toHaveLength(1);
    expect(w.taken).toEqual([{ tool: PHONE, body: RINGING }]);
  });

  it('not answered within the wait: the fallback comes back in the receiver\'s shape, the relay stops waiting, and the event is never posted again', async () => {
    const w = world({ liveWaitMs: 60 });
    const seen = { fallbacks: 0 };
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.answers(async () => {
      await held;
      return Response.json(NEXT);
    });
    const started = Date.now();
    const answered = await within(w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1', ...live(seen) }), 3_000);
    expect(answered, 'the relay is still waiting for the install, long past its wait').not.toBe('waiting');
    if (answered === 'waiting') return;
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ data: { instructions: '<Say>We cannot take your call right now. Please try again later.</Say><Hangup/>' } });
    expect(seen.fallbacks).toBe(1);
    expect(w.requests).toHaveLength(1);
    expect(w.requests[0]?.signal.aborted).toBe(true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(w.requests).toHaveLength(1);
    expect(seen.fallbacks).toBe(1);
  });

  it('waits 8 seconds for the install unless the relay is told another wait', async () => {
    expect(RELAY_LIVE_WAIT_MS).toBe(8_000);
    vi.useFakeTimers();
    try {
      const w = world();
      const seen = { fallbacks: 0 };
      w.reaches(() => new Promise<Response>(() => undefined));
      let answered: Response | null = null;
      const waiting = w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1', ...live(seen) }).then((response) => (answered = response));
      await vi.advanceTimersByTimeAsync(7_999);
      expect(answered, 'answered before 8 seconds had passed').toBeNull();
      expect(seen.fallbacks).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(seen.fallbacks).toBe(1);
      expect(await (answered as unknown as Response).json()).toEqual(FALLBACK);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(w.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('to an install that cannot be reached is answered with the fallback at once, where any other event is the relay\'s to post again', async () => {
    const w = world({ liveWaitMs: 5_000 });
    const seen = { fallbacks: 0 };
    w.reaches(() => Promise.reject(new TypeError('fetch failed: connection refused')));
    const answered = await within(w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1', ...live(seen) }), 2_000);
    expect(answered).not.toBe('waiting');
    if (answered === 'waiting') return;
    expect(await answered.json()).toEqual(FALLBACK);
    expect(seen.fallbacks).toBe(1);
    expect(w.requests).toHaveLength(1);
    const lost = await thrown(w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: '{}' }, { id: 'evt_2' }));
    expect(lost).toBeInstanceOf(TypeError);
    expect(w.requests).toHaveLength(2);
  });

  it("regression: a live event the install answered with an error of its own was passed to the carrier: anything but a success is answered with the fallback, as when it does not answer, is not posted again, and is kept with why", async () => {
    const w = world({ liveWaitMs: 2_000 });
    const seen = { fallbacks: 0 };
    const statuses = [500, 502, 503, 400, 401, 403, 404, 422, 429];
    const answered: [number, number, unknown][] = [];
    for (const [n, status] of statuses.entries()) {
      w.answers(() => Response.json({ error: { code: 'internal', message: 'The install could not take the event.' } }, { status }));
      const response = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: `evt_${n}`, ...live(seen) });
      answered.push([status, response.status, await response.json()]);
    }
    expect(answered).toEqual(statuses.map((status) => [status, 200, FALLBACK]));
    const unknown = await w.relay.event({ url: HOOKS, key: KEY_B }, { to: PHONE, body: RINGING }, { id: 'evt_key', ...live(seen) });
    expect([unknown.status, await unknown.json()]).toEqual([200, FALLBACK]);
    expect(seen.fallbacks).toBe(statuses.length + 1);
    expect(w.requests).toHaveLength(statuses.length + 1);
    expect(w.liveFailures).toEqual([...statuses, 401].map((status) => ({ to: PHONE, why: `answered ${status}` })));
    w.answers(() => Response.json(NEXT));
    const taken = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_ok', ...live(seen) });
    expect([taken.status, await taken.json()]).toEqual([200, NEXT]);
    expect(seen.fallbacks).toBe(statuses.length + 1);
    expect(w.liveFailures).toHaveLength(statuses.length + 1);
  });

  it('an event that is not live and that the install answers with an error of its own is answered as the install answered it, whatever the status, and is kept as no live failure', async () => {
    const w = world({ liveWaitMs: 2_000 });
    const REPORT = JSON.stringify({ provider: 'carrier', connection: 'AC_acme', payload: '{"type":"call","id":"evt_drop","data":{"carrierCallId":"CA1","event":"drop-delivered"}}', signature: 'sig' });
    const statuses = [500, 502, 503, 400, 401, 403, 404, 422, 429];
    const answered: [number, number, unknown][] = [];
    for (const [n, status] of statuses.entries()) {
      w.answers(() => Response.json({ error: { code: 'internal', message: `The install could not take the event (${status}).` } }, { status }));
      const response = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: REPORT }, { id: `evt_${n}` });
      answered.push([status, response.status, await response.json()]);
    }
    expect(answered).toEqual(statuses.map((status) => [status, status, { error: { code: 'internal', message: `The install could not take the event (${status}).` } }]));
    const unknown = await w.relay.event({ url: HOOKS, key: KEY_B }, { to: PHONE, body: REPORT }, { id: 'evt_key' });
    expect(unknown.status).toBe(401);
    expect(w.requests).toHaveLength(statuses.length + 1);
    expect(w.liveFailures).toEqual([]);
  });
});

describe('an event posted again', () => {
  it('by someone who captured it, without the key: unchanged it is answered as it was for 5 minutes, reaching its receiver once, and then refused, and changed in any way it is refused', async () => {
    const w = world();
    const body = event();
    const captured = signRelay(KEY_A, 'evt_1', T0, body);
    const replay = (headers: Record<string, string>, sent = body) => w.route(new Request(`${HOOKS}${RELAY_EVENT_PATH}`, { method: 'POST', headers, body: sent }));
    expect((await replay(captured)).status).toBe(200);
    w.clock.install = T0 + 4 * MINUTE;
    expect((await replay(captured)).status).toBe(200);
    expect((await replay(captured, event({ to: TEXTS }))).status).toBe(401);
    expect((await replay({ ...captured, 'webhook-id': 'evt_2' })).status).toBe(401);
    w.clock.install = T0 + 6 * MINUTE;
    expect((await replay({ ...captured, 'webhook-timestamp': String(Math.floor((T0 + 6 * MINUTE) / 1000)) })).status).toBe(401);
    expect((await replay(captured)).status).toBe(401);
    expect(w.taken).toHaveLength(1);
  });

  it('regression: an event id was not taken once: the same id with the same payload is answered as before and not handed over again, another payload under it is refused (422), and an answer that says "not taken" is not kept', async () => {
    const w = world();
    let n = 0;
    w.answers(() => Response.json({ data: { applied: true, taken: ++n } }));
    const text = (sid: string) => JSON.stringify({ provider: 'twilio', payload: JSON.stringify({ MessageSid: sid }), signature: 's' });
    const first = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM1') }, { id: 'evt_1' });
    const again = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM1') }, { id: 'evt_1' });
    expect([first.status, await first.json()]).toEqual([200, { data: { applied: true, taken: 1 } }]);
    expect([again.status, await again.json()]).toEqual([200, { data: { applied: true, taken: 1 } }]);
    expect(w.taken).toHaveLength(1);
    await refusedWith(await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM2') }, { id: 'evt_1' }), 422);
    await refusedWith(await w.relay.event({ url: HOOKS, key: KEY_A }, { to: PHONE, body: text('SM1') }, { id: 'evt_1' }), 422);
    expect(w.taken).toHaveLength(1);
    expect((await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM2') }, { id: 'evt_2' })).status).toBe(200);
    expect(w.taken.map((t) => t.body)).toEqual([text('SM1'), text('SM2')]);
    let down = true;
    w.answers(() => (down ? Response.json({ error: { code: 'internal' } }, { status: 503 }) : Response.json({ data: { applied: true } })));
    expect((await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM3') }, { id: 'evt_3' })).status).toBe(503);
    down = false;
    expect((await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM3') }, { id: 'evt_3' })).status).toBe(200);
    expect(w.taken).toHaveLength(4);
    for (const [n, status] of [401, 429].entries()) {
      w.answers(() => Response.json({ error: { code: 'refused' } }, { status }));
      for (let post = 0; post < 2; post++) expect((await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM4') }, { id: `evt_4_${n}` })).status).toBe(status);
    }
    expect(w.taken).toHaveLength(8);
    w.answers(() => Response.json({ error: { code: 'invalid_input' } }, { status: 422 }));
    for (let post = 0; post < 2; post++) expect((await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: text('SM5') }, { id: 'evt_5' })).status).toBe(422);
    expect(w.taken).toHaveLength(9);
  });

  it('while an earlier post of an event is still being taken, a repeat is answered 503 and reaches no receiver; once the first has answered, the repeat is answered as it was', async () => {
    const w = world();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.answers(async () => {
      await held;
      return Response.json({ data: { applied: true } });
    });
    const first = w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: 'a text' }, { id: 'evt_1' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(w.taken).toHaveLength(1);
    const meanwhile = await Promise.race([w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: 'a text' }, { id: 'evt_1' }), new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 1_000))]);
    try {
      expect(meanwhile).not.toBe('still waiting');
      if (meanwhile !== 'still waiting') await refusedWith(meanwhile, 503);
      expect(w.taken).toHaveLength(1);
    } finally {
      release();
    }
    expect((await first).status).toBe(200);
    const after = await w.relay.event({ url: HOOKS, key: KEY_A }, { to: TEXTS, body: 'a text' }, { id: 'evt_1' });
    expect([after.status, await after.json()]).toEqual([200, { data: { applied: true } }]);
    expect(w.taken).toHaveLength(1);
  });

  it('a route given no record of taken events hands every post to its receiver', async () => {
    const handed: string[] = [];
    const route = relayEvents({ key: KEY_A, receivers: { [TEXTS]: (body) => (handed.push(body), Promise.resolve(Response.json({ data: {} }))) }, now: () => T0 });
    const body = event({ to: TEXTS, body: 'a text' });
    for (let post = 0; post < 2; post++) expect((await route(new Request(`${HOOKS}${RELAY_EVENT_PATH}`, { method: 'POST', headers: signRelay(KEY_A, 'evt_1', T0, body), body }))).status).toBe(200);
    expect(handed).toEqual(['a text', 'a text']);
  });
});

describe('attacks on an event', () => {
  it("signed with another install's key reaches no tool of this install", async () => {
    const w = world();
    await refusedWith(await w.relay.event({ url: HOOKS, key: KEY_B }, { to: PHONE, body: RINGING }, { id: 'evt_1' }), 401);
    await refusedWith(await w.raw({ key: { id: KEY_A.id, secret: KEY_B.secret }, id: 'evt_1', body: event() }), 401);
    await refusedWith(await w.raw({ key: { id: KEY_B.id, secret: KEY_A.secret }, id: 'evt_1', body: event() }), 401);
    expect(w.taken).toEqual([]);
    const b = world({ key: KEY_B });
    await refusedWith(await b.relay.event({ url: 'https://hooks.install-b.test', key: KEY_A }, { to: PHONE, body: RINGING }, { id: 'evt_1' }), 401);
    expect(b.taken).toEqual([]);
    expect((await b.relay.event({ url: 'https://hooks.install-b.test', key: KEY_B }, { to: PHONE, body: RINGING }, { id: 'evt_1' })).status).toBe(200);
  });

  it('whose `to` is a name every object has reaches nothing: 404', async () => {
    const w = world();
    for (const to of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '__defineGetter__', '__lookupGetter__', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'then']) {
      const response = await w.raw({ id: `evt:${to}`, body: event({ to }) });
      expect(response.status, to).toBe(404);
    }
    expect(w.taken).toEqual([]);
  });

  it('reaches only the receivers the install was composed with: with none, every `to` is 404', async () => {
    const reached: string[] = [];
    const route = relayEvents({ key: KEY_A, receivers: {}, now: () => T0 });
    const only = relayEvents({ key: KEY_A, receivers: { [PHONE]: (body) => (reached.push(body), Promise.resolve(Response.json({ data: {} }))) }, now: () => T0 });
    const post = (to: string, take: (request: Request) => Promise<Response>) => {
      const body = event({ to });
      return take(new Request(`${HOOKS}${RELAY_EVENT_PATH}`, { method: 'POST', headers: signRelay(KEY_A, `evt:${to}`, T0, body), body }));
    };
    for (const to of [PHONE, TEXTS, 'contacts.create']) expect((await post(to, route)).status, to).toBe(404);
    expect((await post(PHONE, only)).status).toBe(200);
    expect((await post(TEXTS, only)).status).toBe(404);
    expect(reached).toEqual([RINGING]);
  });

  it('a signed call is no event and a signed event is no call: neither direction is taken for the other', async () => {
    const w = world();
    const call = JSON.stringify({ seam: 'phone.carrier', method: PHONE, args: [RINGING] } satisfies RelayCall);
    await refusedWith(await w.raw({ id: 'phone.carrier:call:op_1', body: call }), 400);
    expect(w.taken).toEqual([]);
    const asked: unknown[][] = [];
    const relay = createRelay({
      installs: (keyId) => Promise.resolve(keyId === KEY_A.id ? { id: 'install_a', secrets: [KEY_A.secret] } : null),
      seams: [serve(defineSeam<{ send(to: string): Promise<string> }>('test.carrier', ['send']), { send: (...args) => (asked.push(args), Promise.resolve('SM1')) })],
      now: () => T0,
    });
    const body = JSON.stringify({ to: 'send', body: '+15550100', seam: 7 });
    await refusedWith(await relay.fetch(new Request(`${RELAY}${RELAY_CALL_PATH}`, { method: 'POST', headers: signRelay(KEY_A, 'evt_1', T0, body), body })), 400);
    await refusedWith(await relay.fetch(new Request(`${RELAY}${RELAY_CALL_PATH}`, { method: 'POST', headers: signRelay(KEY_A, 'evt_1', T0, event()), body: event() })), 400);
    expect(asked).toEqual([]);
  });
});

type Sent = { status: 'sent'; providerId: string } | { status: 'refused'; reason: string } | { status: 'throttled' };
interface Sender {
  send(request: { ref: string; to: string; body: string }): Promise<Sent>;
  lookup(ref: string): Promise<{ providerId: string } | false>;
}
const sentSettles = (method: string, answer: RelayAnswer): boolean => method === 'send' && !(answer.ok && (answer.value as Sent | null)?.status === 'sent');
const OPEN = defineSeam<Sender>('test.open', ['send', 'lookup'], { open: sentSettles });
const KEPT = defineSeam<Sender>('test.kept', ['send', 'lookup']);

function fakeSender() {
  const asked: { method: string; args: unknown[] }[] = [];
  const next: (Sent['status'] | Error)[] = [];
  let gate: Promise<void> | null = null;
  const target: Sender = {
    async send(request) {
      asked.push({ method: 'send', args: [request] });
      const n = asked.filter((a) => a.method === 'send').length;
      const outcome = next.shift() ?? 'sent';
      if (gate) await gate;
      if (outcome instanceof Error) throw outcome;
      if (outcome === 'sent') return { status: 'sent', providerId: `SM${n}` };
      return outcome === 'refused' ? { status: 'refused', reason: 'The number is not a mobile.' } : { status: 'throttled' };
    },
    lookup(ref) {
      asked.push({ method: 'lookup', args: [ref] });
      return Promise.resolve(false);
    },
  };
  return {
    target,
    asked,
    next,
    sends: () => asked.filter((a) => a.method === 'send').length,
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

const INSTALLS: Record<string, RelayInstall> = { rk_a: { id: 'install_a', secrets: [KEY_A.secret] } };

function calls(options: Pick<RelayOptions, 'guard' | 'price'> = {}) {
  const provider = fakeSender();
  const judged: { method: string; answer: RelayAnswer }[] = [];
  const relay = createRelay({
    installs: (keyId) => Promise.resolve(Object.hasOwn(INSTALLS, keyId) ? (INSTALLS[keyId] ?? null) : null),
    seams: [serve({ ...OPEN, open: (method, answer) => (judged.push({ method, answer }), sentSettles(method, answer)) }, provider.target), serve(KEPT, provider.target)],
    now: () => T0,
    ...options,
  });
  let nextId: string | undefined;
  const connector = relayConnector({ url: RELAY, key: KEY_A, fetch: (request) => relay.fetch(request), now: () => T0 });
  const via = (seam: typeof OPEN): Sender => connector.seam(seam, { key: () => nextId });
  const raw = (id: string, call: RelayCall): Promise<Response> => {
    const body = JSON.stringify(call);
    return relay.fetch(new Request(`${RELAY}${RELAY_CALL_PATH}`, { method: 'POST', headers: signRelay(KEY_A, id, T0, body), body }));
  };
  return {
    provider,
    judged,
    open: via(OPEN),
    kept: via(KEPT),
    raw,
    id(id: string | undefined) {
      nextId = id;
    },
  };
}

const TEXT = { ref: 'msg_1', to: '+15550100', body: 'Hi Ada' };

describe("a seam's open answers", () => {
  it('an answer that leaves the call open is forgotten: made again under the same id, the provider is asked again', async () => {
    const w = calls();
    w.id('send.sms:msg_1');
    w.provider.next.push('throttled', 'refused');
    expect(await w.open.send(TEXT)).toEqual({ status: 'throttled' });
    expect(await w.open.send(TEXT)).toEqual({ status: 'refused', reason: 'The number is not a mobile.' });
    expect(w.provider.sends()).toBe(2);
    expect(await w.open.send(TEXT)).toEqual({ status: 'sent', providerId: 'SM3' });
    expect(w.provider.sends()).toBe(3);
    expect(w.judged.map((j) => [j.method, j.answer.ok && (j.answer.value as Sent).status])).toEqual([['send', 'throttled'], ['send', 'refused'], ['send', 'sent']]);
    expect(w.judged[2]?.answer).toEqual({ ok: true, value: { status: 'sent', providerId: 'SM3' }, cost: null });
  });

  it('the answer that settles the call is kept: a repeat asks the provider nothing and is answered as before', async () => {
    const w = calls({ price: () => ({ micros: 7_900, currency: 'USD' }) });
    w.id('send.sms:msg_1');
    w.provider.next.push('throttled');
    await w.open.send(TEXT);
    const sent = await w.open.send(TEXT);
    expect(sent).toEqual({ status: 'sent', providerId: 'SM2' });
    for (let n = 0; n < 3; n++) expect(await w.open.send(TEXT)).toEqual(sent);
    expect(w.provider.sends()).toBe(2);
    const again = await w.raw('send.sms:msg_1', { seam: 'test.open', method: 'send', args: [TEXT] });
    expect(await again.json()).toEqual({ ok: true, value: sent, cost: { micros: 7_900, currency: 'USD' } });
    expect(w.provider.sends()).toBe(2);
  });

  it("the provider's error under an open seam is asked again, where a seam with no `open` keeps it", async () => {
    const w = calls();
    w.id('send.sms:msg_1');
    w.provider.next.push(Object.assign(new Error('The carrier is not reachable.'), { code: 'unavailable' }));
    const error = await thrown(w.open.send(TEXT));
    expect((error as { code?: unknown }).code).toBe('unavailable');
    expect(error).not.toBeInstanceOf(RelayRefusal);
    expect(error).not.toBeInstanceOf(RelayUncertain);
    expect(await w.open.send(TEXT)).toEqual({ status: 'sent', providerId: 'SM2' });
    expect(w.provider.sends()).toBe(2);
    w.id('kept:msg_2');
    w.provider.next.push(Object.assign(new Error('The carrier is not reachable.'), { code: 'unavailable' }));
    expect(((await thrown(w.kept.send(TEXT))) as { code?: unknown }).code).toBe('unavailable');
    expect(((await thrown(w.kept.send(TEXT))) as { code?: unknown }).code).toBe('unavailable');
    expect(w.provider.sends()).toBe(3);
  });

  it('a seam with no `open` keeps every answer, as before: a refused send is not asked again, beside an open seam on the same relay', async () => {
    const w = calls();
    w.id('kept:msg_1');
    w.provider.next.push('refused');
    const refused = await w.kept.send(TEXT);
    expect(refused).toEqual({ status: 'refused', reason: 'The number is not a mobile.' });
    expect(await w.kept.send(TEXT)).toEqual(refused);
    expect(w.provider.sends()).toBe(1);
    w.id('lookup:1');
    expect(await w.open.lookup('msg_1')).toBe(false);
    expect(await w.open.lookup('msg_1')).toBe(false);
    expect(w.provider.asked.filter((a) => a.method === 'lookup')).toHaveLength(1);
    expect(w.judged.map((j) => j.method)).toEqual(['lookup']);
  });

  it('while a call is running a repeat is not known (409) and asks the provider nothing; once it ends open, the next one runs', async () => {
    const w = calls();
    w.id('send.sms:msg_1');
    w.provider.next.push('throttled');
    const release = w.provider.hold();
    try {
      const first = w.open.send(TEXT);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(w.provider.sends()).toBe(1);
      const meanwhile = await Promise.race([thrown(w.open.send(TEXT)), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1_000))]);
      expect(meanwhile).toBeInstanceOf(RelayUncertain);
      expect((await w.raw('send.sms:msg_1', { seam: 'test.open', method: 'send', args: [TEXT] })).status).toBe(409);
      expect(w.provider.sends()).toBe(1);
      release();
      expect(await first).toEqual({ status: 'throttled' });
    } finally {
      release();
    }
    expect(await w.open.send(TEXT)).toEqual({ status: 'sent', providerId: 'SM2' });
    expect(w.provider.sends()).toBe(2);
  });

  it("a refusal by the relay's guard leaves nothing behind either, before or after an open answer: once it lets the call through, the same id runs", async () => {
    let refuse: { status: 402 | 403; reason: string } | null = { status: 402, reason: "The install's balance cannot cover this call." };
    const w = calls({ guard: () => Promise.resolve(refuse) });
    w.id('send.sms:msg_1');
    const broke = await thrown(w.open.send(TEXT));
    expect(broke).toBeInstanceOf(RelayRefusal);
    expect((broke as RelayRefusal).status).toBe(402);
    expect(w.provider.sends()).toBe(0);
    refuse = null;
    w.provider.next.push('throttled');
    expect(await w.open.send(TEXT)).toEqual({ status: 'throttled' });
    refuse = { status: 403, reason: 'This install has reached its limit of texts for today.' };
    const limited = await thrown(w.open.send(TEXT));
    expect({ status: (limited as RelayRefusal).status, message: (limited as RelayRefusal).message }).toEqual({ status: 403, message: 'This install has reached its limit of texts for today.' });
    expect(w.provider.sends()).toBe(1);
    refuse = null;
    expect(await w.open.send(TEXT)).toEqual({ status: 'sent', providerId: 'SM2' });
    expect(w.provider.sends()).toBe(2);
    expect(await w.open.send(TEXT)).toEqual({ status: 'sent', providerId: 'SM2' });
    expect(w.provider.sends()).toBe(2);
  });
});

describe('an id shared by a send and its lookup', () => {
  it('never sends twice: a send under the id of a send that went is not run again, whatever its method or arguments', async () => {
    const w = calls();
    const sent = await w.raw('send.sms:msg_1', { seam: 'test.open', method: 'send', args: [TEXT] });
    expect(((await sent.json()) as { value: Sent }).value.status).toBe('sent');
    await w.raw('send.sms:msg_1', { seam: 'test.open', method: 'send', args: [{ ...TEXT, to: '+15550199' }] });
    await w.raw('send.sms:msg_1', { seam: 'test.open', method: 'lookup', args: ['msg_1'] });
    expect(w.provider.asked).toHaveLength(1);
  });

  it("regression: a send under an id its lookup used was answered with the lookup's result, as if it had gone: it is refused (422), nothing is sent, and the lookup's own repeat is still answered", async () => {
    const w = calls();
    w.id('send.sms:msg_1');
    expect(await w.open.lookup('msg_1')).toBe(false);
    const sent = await thrown(w.open.send(TEXT));
    expect(sent).toBeInstanceOf(RelayRefusal);
    expect((sent as RelayRefusal).status).toBe(422);
    expect(w.provider.sends()).toBe(0);
    expect(await w.open.lookup('msg_1')).toBe(false);
    expect(w.provider.asked).toHaveLength(1);
  });
});
