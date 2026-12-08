// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { MINUTE, later, poll } from './attack-bulk-send.ts';
import { fresh, phone, stored } from './attack-conversations.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const SAM = 'Sam';
const CHARGED = ['settled', 'charged', 'charged_late'];

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { channels: true, social: true } });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 500)}` : `refused ${o.error.code}: ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);
const words = (o: Outcome): string => (o.ok ? '' : `${o.error.message} ${(o.error.fields ?? []).map((f) => f.message).join(' ')}`);
const settle = async () => {
  await h.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await h.engine?.settle();
};
const relayed = (at: number, seam: RegExp) => h.fakes.relay.calls.slice(at).filter((c) => seam.test(c.seam ?? '')).map((c) => `${c.method ?? '?'}:${c.status ?? 'none'}${c.ran ? '+' : ''}`);
const directions = () => h.fakes.relay.broker.directions;

function atFinish(misbehave: () => void): () => void {
  const list = directions();
  const push = list.push.bind(list);
  list.push = (...items) => {
    list.push = push;
    misbehave();
    return push(...items);
  };
  return () => {
    list.push = push;
  };
}

function well(): void {
  h.fakes.relay.down(false);
  h.fakes.relay.garbleNext(0);
  h.fakes.relay.loseNext(0);
  h.fakes.relay.refuseNext(402, '', 0);
}

interface Usage {
  item: string;
  outcome: string;
}
async function charged(): Promise<number> {
  const page = ok<{ usage: Usage[] }>(await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }), "reading Acme's usage");
  return page.usage.filter((u) => CHARGED.includes(u.outcome)).length;
}

const LEVEL = 'relay.sign-in needs an Approved install, and this one is Instant. The install\'s Owner applies for Approved at https://relay.harness.example/account.';
const BALANCE = "This install's relay balance cannot cover the call.";
const NOT_ANSWERED = /relay did not answer.*nothing was connected.*try connecting again/i;
const escaped = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

interface Refusal {
  what: string;
  status: 401 | 402 | 403 | 429;
  code?: string;
  reason: string;
}
const PASSES: readonly Refusal[] = [
  { what: '402 `balance`', status: 402, code: 'balance', reason: BALANCE },
  { what: '401 `key`', status: 401, code: 'key', reason: 'The relay key or the signature is not one the relay knows.' },
  { what: '403 `limit`', status: 403, code: 'limit', reason: 'This install has reached its limit of 200 messages in 24 hours.' },
  { what: '403 `suspended`', status: 403, code: 'suspended', reason: 'This install is suspended: its account is under review.' },
  { what: '429', status: 429, reason: 'Too many calls: try again shortly.' },
];
const STANDS: readonly Refusal[] = [
  { what: '403 `level`', status: 403, code: 'level', reason: LEVEL },
  { what: '403 with no code', status: 403, reason: 'A rule of this relay refuses the call.' },
];
const refuse = (refusal: Refusal, times = 100_000) => h.fakes.relay.refuseNext(refusal.status as 402, refusal.reason, times, refusal.code);

const MISBEHAVIOURS: readonly { what: string; make: () => void; reads: RegExp; finish: string }[] = [
  { what: 'the relay does not answer', make: () => h.fakes.relay.down(), reads: NOT_ANSWERED, finish: 'finish:none' },
  { what: 'something that is not the relay answers', make: () => h.fakes.relay.garbleNext(1), reads: NOT_ANSWERED, finish: 'finish:502' },
  { what: "the relay's answer is lost", make: () => h.fakes.relay.loseNext(1), reads: NOT_ANSWERED, finish: 'finish:none' },
  ...[...STANDS, ...PASSES].map((refusal) => ({ what: `the relay refuses with ${refusal.what}`, make: () => refuse(refusal, 1), reads: escaped(refusal.reason), finish: `finish:${refusal.status}` })),
];

describe('connecting when the relay misbehaves', () => {
  it("a Channel account whose sign-in the relay does not finish is not connected, the person reads why (the relay's own reason when it refused), and connecting again connects it once", async () => {
    for (const wrong of MISBEHAVIOURS) {
      const name = fresh('Relay trouble');
      const address = phone();
      const at = h.fakes.relay.calls.length;
      const connect = () => rest(h, ADMIN).call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address }) } });
      const restore = atFinish(wrong.make);
      let outcome: Outcome;
      try {
        outcome = await connect();
      } finally {
        restore();
        well();
      }
      expect(outcome.ok ? 'connected' : outcome.error.code, `${wrong.what}: ${said(outcome)}`).toBe('invalid_input');
      expect(words(outcome), wrong.what).toMatch(wrong.reads);
      expect(relayed(at, /^relay\.sign-in$/), wrong.what).toEqual(['start:200', wrong.finish]);
      const { rows: none } = await h.pools.admin.query<{ status: string }>('SELECT status FROM channel_accounts WHERE name = $1', [name]);
      expect(none, `${wrong.what}: nothing is connected`).toEqual([]);
      const again = await connect();
      expect(again.ok, `${wrong.what}, then: ${said(again)}`).toBe(true);
      const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM channel_accounts WHERE name = $1 AND deleted_at IS NULL', [name]);
      expect(rows, wrong.what).toEqual([{ status: 'healthy' }]);
    }
  }, 600_000);

  it("a social account whose sign-in the relay does not finish is not connected, the person reads why (the relay's own reason when it refused), and connecting again connects it once", async () => {
    for (const wrong of MISBEHAVIOURS) {
      const fake = h.fakes.marketing.social;
      const made = fake.account({ name: fresh('Relay trouble page') });
      const at = h.fakes.relay.calls.length;
      const restore = atFinish(wrong.make);
      let outcome: Outcome;
      try {
        outcome = await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social', code: made.code });
      } finally {
        restore();
        well();
      }
      expect(outcome.ok ? 'connected' : outcome.error.code, `${wrong.what}: ${said(outcome)}`).toBe('invalid_input');
      expect(words(outcome), wrong.what).toMatch(wrong.reads);
      expect(relayed(at, /^relay\.sign-in$/), wrong.what).toEqual(['start:200', wrong.finish]);
      const { rows: none } = await h.pools.admin.query<{ status: string }>('SELECT status FROM social_accounts WHERE external_ref = $1', [made.ref]);
      expect(none, `${wrong.what}: nothing is connected`).toEqual([]);
      const again = await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social', code: fake.approve([made.ref]).code });
      expect(again.ok, `${wrong.what}, then: ${said(again)}`).toBe(true);
      const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM social_accounts WHERE external_ref = $1', [made.ref]);
      expect(rows, wrong.what).toEqual([{ status: 'connected' }]);
    }
  }, 600_000);
});

interface Message {
  id: string;
  status: string;
  statusDetail: string | null;
}

describe('a WhatsApp message when the relay misbehaves', () => {
  let number: { id: string; name: string };
  beforeAll(async () => {
    const name = fresh('Relay line');
    const out = ok<{ connected: { id: string }[] }>(await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address: phone() }) } }), 'connecting a number');
    number = { id: out.connected[0]?.id ?? '', name };
  }, 300_000);

  async function conversation(): Promise<{ id: string; from: string }> {
    const from = phone();
    const body = fresh('hello');
    const result = await h.fakes.whatsapp.receive({ account: number.name, from, body });
    expect(result.status).toBe(200);
    const [row] = await stored(h, body);
    return { id: row?.conversation_id ?? '', from };
  }
  const reply = (conversationId: string, body: string) => rest(h, SAM).call('conversations.send', { conversationId, body });
  const message = async (id: string) => ok<Message>(await rest(h, SAM).call('conversations.messages.get', { id }), 'reading the message');
  const taken = (body: string) => h.fakes.whatsapp.sent.filter((s) => s.body === body);

  it('sent while the relay does not answer is neither failed nor lost: it stays queued, and goes once the relay is back, once', async () => {
    const person = await conversation();
    const body = fresh('Your table is booked');
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.down();
    let sent: Message;
    try {
      sent = ok<Message>(await reply(person.id, body), 'sending while the relay is down');
      await settle();
      const waiting = await message(sent.id);
      expect(waiting.status, `not known is no failure (${waiting.statusDetail ?? ''})`).toBe('queued');
      await later(h, 6 * MINUTE);
      expect((await message(sent.id)).status).toBe('queued');
      expect(taken(body)).toEqual([]);
    } finally {
      well();
    }
    await poll(async () => {
      await later(h, 6 * MINUTE);
      return taken(body).length > 0 ? true : null;
    }, 'the message going once the relay answers');
    await settle();
    await later(h, 12 * MINUTE);
    expect(taken(body)).toHaveLength(1);
    expect(['sent', 'delivered', 'read']).toContain((await message(sent.id)).status);
    const sends = h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'send.whatsapp' && c.method === 'send');
    expect(new Set(sends.map((c) => c.id)).size, 'every send of it carries one id, its reference').toBe(1);
    expect(sends.filter((c) => c.ran)).toHaveLength(1);
  }, 300_000);

  it("whose answer is lost on the way back is not sent twice: the install asks the relay's lookup, and the network has it once", async () => {
    const person = await conversation();
    const body = fresh('See you on Friday');
    const at = h.fakes.relay.calls.length;
    const captured = h.fakes.whatsapp.sent;
    const capture = captured.push.bind(captured);
    captured.push = (...items) => {
      if (items.some((m) => m.body === body)) {
        captured.push = capture;
        h.fakes.relay.loseNext(1);
      }
      return capture(...items);
    };
    let sent: Message;
    try {
      sent = ok<Message>(await reply(person.id, body), 'sending while the answer is lost');
      await settle();
    } finally {
      captured.push = capture;
      well();
    }
    expect(taken(body)).toHaveLength(1);
    expect((await message(sent.id)).status).toBe('queued');
    expect(relayed(at, /^send\.whatsapp$/)).toEqual(['send:none+']);
    await poll(async () => {
      await later(h, 6 * MINUTE);
      return (await message(sent.id)).status === 'queued' ? null : true;
    }, 'the lost message being found');
    await later(h, 12 * MINUTE);
    expect(['sent', 'delivered', 'read']).toContain((await message(sent.id)).status);
    expect(taken(body)).toHaveLength(1);
    const calls = relayed(at, /^send\.whatsapp$/);
    expect(calls.filter((c) => c === 'lookup:200+').length, `the relay ran the install's lookup (${calls.join(', ')})`).toBeGreaterThan(0);
    expect(calls.filter((c) => c.startsWith('send:') && c.endsWith('+')), 'sends that reached the network').toEqual(['send:none+']);
  }, 300_000);

  it('the relay refuses for a cause that passes (402 balance, 401 key, 403 limit, 403 suspended, 429) waits: it stays queued while the relay refuses, is asked of the relay again, and goes once the relay stops refusing, once, under the same reference', async () => {
    for (const refusal of PASSES) {
      const person = await conversation();
      const body = fresh('Your order is ready');
      const at = h.fakes.relay.calls.length;
      refuse(refusal);
      let sent: Message;
      try {
        sent = ok<Message>(await reply(person.id, body), `sending while the relay answers ${refusal.what}`);
        await settle();
        const waiting = await message(sent.id);
        expect(waiting.status, `${refusal.what}: ${waiting.statusDetail ?? ''}`).toBe('queued');
        await later(h, 90_000);
        expect((await message(sent.id)).status, refusal.what).toBe('queued');
        expect(taken(body), refusal.what).toEqual([]);
        expect(relayed(at, /^send\.whatsapp$/).filter((c) => c === `send:${refusal.status}`).length, `${refusal.what}: asks of the relay while it refuses`).toBeGreaterThan(1);
      } finally {
        well();
      }
      await poll(async () => {
        await later(h, MINUTE);
        return taken(body).length > 0 ? true : null;
      }, `the message going once the relay stops answering ${refusal.what}`);
      await later(h, 12 * MINUTE);
      expect(taken(body), refusal.what).toHaveLength(1);
      expect(['sent', 'delivered', 'read'], refusal.what).toContain((await message(sent.id)).status);
      const ids = h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'send.whatsapp' && c.method === 'send').map((c) => c.id);
      expect(new Set(ids).size, `${refusal.what}: the reference it was sent under, however often`).toBe(1);
    }
  }, 600_000);

  it("the relay refuses for a cause that stands (403 level, a 403 with no code) fails with the relay's reason, reaches no network and charges nothing; it is not tried again, and the same words sent anew go", async () => {
    for (const refusal of STANDS) {
      const person = await conversation();
      const body = fresh('Your table is ready');
      const before = await charged();
      const at = h.fakes.relay.calls.length;
      refuse(refusal, 5);
      let sent: Message;
      try {
        sent = ok<Message>(await reply(person.id, body), `sending while the relay answers ${refusal.what}`);
        await settle();
      } finally {
        well();
      }
      const failed = await message(sent.id);
      expect(failed.status, refusal.what).toBe('failed');
      expect(failed.statusDetail ?? '', `${refusal.what}: the message shows why`).toContain(refusal.reason);
      expect(failed.statusDetail ?? '').toContain('relay_403');
      expect(relayed(at, /^send\.whatsapp$/), refusal.what).toEqual(['send:403']);
      expect(taken(body)).toEqual([]);
      await later(h, 12 * MINUTE);
      expect((await message(sent.id)).status).toBe('failed');
      expect(relayed(at, /^send\.whatsapp$/)).toEqual(['send:403']);
      expect(await charged(), 'nothing is charged for a message that did not go').toBe(before);
      const again = ok<Message>(await reply(person.id, body), 'sending again once the relay lets it');
      await settle();
      expect(again.id).not.toBe(sent.id);
      expect(taken(body)).toHaveLength(1);
    }
  }, 300_000);

  it("on a connection that has ended at the relay is refused with 403 and reaches no network: it fails with the relay's reason", async () => {
    const name = fresh('Withdrawn line');
    const out = ok<{ connected: { id: string }[] }>(await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address: phone() }) } }), 'connecting a number');
    const handle = directions().at(-1)?.handle ?? '';
    const from = phone();
    const hello = fresh('hello');
    expect((await h.fakes.whatsapp.receive({ account: name, from, body: hello })).status).toBe(200);
    const [row] = await stored(h, hello);
    const body = fresh('Still there?');
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.broker.revoke(handle);
    const sent = ok<Message>(await reply(row?.conversation_id ?? '', body), 'sending on the ended connection');
    await settle();
    const failed = await message(sent.id);
    expect(failed.status).toBe('failed');
    expect(failed.statusDetail ?? '').toMatch(/not one this install made through this relay/);
    expect(relayed(at, /^send\.whatsapp$/)).toEqual(['send:403']);
    expect(taken(body)).toEqual([]);
    expect(out.connected[0]?.id).toBeDefined();
  }, 300_000);
});

interface Post {
  id: string;
  status: string;
  targets: { accountId: string; status: string; reason: string | null }[];
}

describe('a post when the relay misbehaves', () => {
  async function drafted(text: string): Promise<{ account: { id: string }; ref: string; post: Post; handle: string }> {
    const made = h.fakes.marketing.social.account({ name: fresh('Relay page') });
    const account = ok<{ accounts: { id: string }[] }>(await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social', code: made.code }), 'connecting a page').accounts[0];
    const handle = directions().at(-1)?.handle ?? '';
    const post = ok<Post>(await rest(h, SAM).call('social.posts.create', { accountIds: [account?.id], text }), 'drafting a post');
    return { account: { id: account?.id ?? '' }, ref: made.ref, post, handle };
  }
  const publish = (id: string) => rest(h, SAM).call('social.posts.publish', { id });
  const postOf = async (id: string) => ok<Post>(await rest(h, SAM).call('social.posts.get', { id }), 'reading the post');
  const onNetwork = (ref: string, text: string) => h.fakes.marketing.social.posts(ref).filter((p) => p.text === text);
  const brief = (p: Post) => JSON.stringify({ status: p.status, targets: p.targets.map((t) => [t.status, t.reason]) });

  it("published while the relay does not answer is not failed and never published twice: once the relay is back the install asks its lookup, and the post says nobody can tell whether it went", async () => {
    const text = fresh('Fresh bread every morning');
    const d = await drafted(text);
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.down();
    try {
      ok(await publish(d.post.id), 'publishing while the relay is down');
      await later(h, MINUTE);
      const waiting = await postOf(d.post.id);
      expect(waiting.targets[0]?.status, brief(waiting)).not.toBe('failed');
      expect(onNetwork(d.ref, text)).toEqual([]);
    } finally {
      well();
    }
    const unknown = await poll(async () => {
      await later(h, 6 * MINUTE);
      const now = await postOf(d.post.id);
      return now.targets[0]?.status === 'unknown' ? now : null;
    }, 'the post being looked up once the relay answers', 30_000);
    expect(unknown.targets[0]?.reason ?? '', brief(unknown)).toMatch(/cannot tell whether it went/);
    await later(h, 30 * MINUTE);
    expect(onNetwork(d.ref, text)).toEqual([]);
    expect(relayed(at, /^send\.social$/)).toEqual(['send:none', 'lookup:200+']);
  }, 300_000);

  it("whose answer is lost on the way back is not published twice: the install asks the relay's lookup, and the network has it once", async () => {
    const text = fresh('Soups made in house');
    const d = await drafted(text);
    const at = h.fakes.relay.calls.length;
    const provider = h.fakes.marketing.socialProvider;
    const send = provider.send.bind(provider);
    provider.send = async (request, options) => {
      const result = await send(request, options);
      if (onNetwork(d.ref, text).length > 0) {
        provider.send = send;
        h.fakes.relay.loseNext(1);
      }
      return result;
    };
    try {
      ok(await publish(d.post.id), 'publishing while the answer is lost');
      await later(h, MINUTE);
    } finally {
      provider.send = send;
      well();
    }
    expect(onNetwork(d.ref, text)).toHaveLength(1);
    expect(relayed(at, /^send\.social$/).filter((c) => c.startsWith('send:'))).toEqual(['send:none+']);
    await poll(async () => {
      await later(h, 6 * MINUTE);
      return (await postOf(d.post.id)).status === 'published' ? true : null;
    }, 'the lost post being found');
    await later(h, 30 * MINUTE);
    expect(onNetwork(d.ref, text)).toHaveLength(1);
    const calls = relayed(at, /^send\.social$/);
    expect(calls.filter((c) => c === 'lookup:200+').length, `the relay ran the install's lookup (${calls.join(', ')})`).toBeGreaterThan(0);
    expect(calls.filter((c) => c.startsWith('send:') && c.endsWith('+')), 'publishes that reached the network').toEqual(['send:none+']);
  }, 300_000);

  it('the relay refuses for a cause that passes (402 balance, 401 key, 403 limit, 403 suspended, 429) waits: it is not failed and not on the network while the relay refuses, is asked of the relay again, and is published once the relay stops refusing, once', async () => {
    for (const refusal of PASSES) {
      const text = fresh('New prices from Monday');
      const d = await drafted(text);
      const at = h.fakes.relay.calls.length;
      refuse(refusal);
      try {
        ok(await publish(d.post.id), `publishing while the relay answers ${refusal.what}`);
        await later(h, 90_000);
        const waiting = await postOf(d.post.id);
        expect(waiting.targets[0]?.status, `${refusal.what}: ${brief(waiting)}`).not.toBe('failed');
        expect(onNetwork(d.ref, text), refusal.what).toEqual([]);
        expect(relayed(at, /^send\.social$/).filter((c) => c === `send:${refusal.status}`).length, `${refusal.what}: asks of the relay while it refuses`).toBeGreaterThan(1);
      } finally {
        well();
      }
      await poll(async () => {
        await later(h, MINUTE);
        return onNetwork(d.ref, text).length > 0 ? true : null;
      }, `the post going once the relay stops answering ${refusal.what}`);
      await later(h, 30 * MINUTE);
      expect(onNetwork(d.ref, text), refusal.what).toHaveLength(1);
      const out = await postOf(d.post.id);
      expect(out.status, `${refusal.what}: ${brief(out)}`).toBe('published');
      const ids = h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'send.social' && c.method === 'send').map((c) => c.id);
      expect(new Set(ids).size, `${refusal.what}: the reference it was sent under, however often`).toBe(1);
      expect(ok<{ status: string }>(await rest(h, ADMIN).call('social-accounts.get', { id: d.account.id }), 'reading the account').status).toBe('connected');
    }
  }, 600_000);

  it("the relay refuses for a cause that stands (403 level, a 403 with no code) fails for that account with the relay's reason and is not on the network; the account stays connected, and published again it goes", async () => {
    for (const refusal of STANDS) {
      const text = fresh('Open on Sunday');
      const d = await drafted(text);
      const before = await charged();
      const at = h.fakes.relay.calls.length;
      refuse(refusal, 5);
      try {
        ok(await publish(d.post.id), `publishing while the relay answers ${refusal.what}`);
        await later(h, MINUTE);
      } finally {
        well();
      }
      const failed = await postOf(d.post.id);
      expect(failed.targets[0]?.status, `${refusal.what}: ${brief(failed)}`).toBe('failed');
      expect(failed.targets[0]?.reason ?? '', `${refusal.what}: the post shows why`).toContain(refusal.reason);
      expect(relayed(at, /^send\.social$/), refusal.what).toEqual(['send:403']);
      await later(h, 12 * MINUTE);
      expect(onNetwork(d.ref, text)).toEqual([]);
      expect(await charged(), 'nothing is charged for a post that did not go').toBe(before);
      expect(ok<{ status: string }>(await rest(h, ADMIN).call('social-accounts.get', { id: d.account.id }), 'reading the account').status).toBe('connected');
      ok(await publish(d.post.id), 'publishing again');
      await later(h, MINUTE);
      expect(onNetwork(d.ref, text)).toHaveLength(1);
    }
  }, 300_000);

  it('on a connection that has ended at the relay is the network\'s "sign-in taken back": nothing is published, the account needs to be connected again, and once it is the post goes out once', async () => {
    const text = fresh('Back after the sign-in');
    const d = await drafted(text);
    const at = h.fakes.relay.calls.length;
    h.fakes.relay.broker.revoke(d.handle);
    ok(await publish(d.post.id), 'publishing on the ended connection');
    await later(h, MINUTE);
    expect(onNetwork(d.ref, text)).toEqual([]);
    expect(relayed(at, /^send\.social$/)).toEqual(['send:403']);
    expect(relayed(at, /^relay\.sign-in$/)).toContain('status:200');
    expect(ok<{ status: string }>(await rest(h, ADMIN).call('social-accounts.get', { id: d.account.id }), 'reading the account').status).toBe('needs-reconnect');
    const waiting = await postOf(d.post.id);
    expect(waiting.targets[0]?.status, brief(waiting)).toBe('waiting-reconnect');
    ok(await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social', code: h.fakes.marketing.social.approve([d.ref]).code }), 'connecting the page again');
    await later(h, 2 * MINUTE);
    expect(onNetwork(d.ref, text)).toHaveLength(1);
    await later(h, 30 * MINUTE);
    expect(onNetwork(d.ref, text)).toHaveLength(1);
    expect((await postOf(d.post.id)).status).toBe('published');
  }, 300_000);
});
