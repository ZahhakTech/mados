// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inspect } from 'node:util';
import { relaySignIn } from '@mados/relay';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { relayChannelCode } from '../src/modules/conversations.ts';
import { relaySocialStates } from '../src/modules/marketing.ts';
import { keptSecret } from '../src/kept-secrets.ts';
import { poll } from './attack-bulk-send.ts';
import { inClear } from './attack-channels.ts';
import { fresh, phone, stored } from './attack-conversations.ts';
import { connected as mailbox } from './attack-mail-sync.ts';
import { sealedHandles } from './attack-provider-relay-sign-in.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const SAM = 'Sam';
const INSTALL = 'install_harness';

let h: Harness;
const events: string[] = [];
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { channels: true, social: true } });
  h.fakes.relay.bindInstall(async (request) => {
    events.push(await request.clone().text());
    return h.api.fetch(request);
  });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 500)}` : `refused ${o.error.code}: ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);
const settle = async () => {
  await h.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await h.engine?.settle();
};
const relayed = (at: number) => h.fakes.relay.calls.slice(at).map((c) => `${c.seam ?? 'page'}.${c.method ?? 'open'}:${c.status ?? 'none'}`);
const directions = () => h.fakes.relay.broker.directions;

interface ChannelAccount {
  id: string;
  channel: string;
  name: string;
  status: string;
}
interface SocialAccount {
  id: string;
  network: string;
  name: string;
  status: string;
}

async function listening<T>(fn: () => Promise<T>): Promise<{ out: T; written: string }> {
  const lines: string[] = [];
  const text = (value: unknown) => (typeof value === 'string' ? value : inspect(value, { depth: 8 }));
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const consoles = methods.map((method) => console[method].bind(console));
  for (const method of methods) console[method] = (...args: unknown[]) => void lines.push(args.map(text).join(' '));
  const streams = [process.stdout, process.stderr].map((stream) => ({ stream, own: Object.getOwnPropertyDescriptor(stream, 'write'), write: stream.write.bind(stream) as (...args: unknown[]) => boolean }));
  for (const { stream, write } of streams) {
    stream.write = (chunk: unknown, ...rest: unknown[]) => {
      lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
      return write(chunk, ...rest);
    };
  }
  try {
    return { out: await fn(), written: lines.join('\n') };
  } finally {
    for (const [n, method] of methods.entries()) {
      const was = consoles[n];
      if (was) console[method] = was;
    }
    for (const { stream, own } of streams) {
      if (own) Object.defineProperty(stream, 'write', own);
      else delete (stream as { write?: unknown }).write;
    }
  }
}

async function keptAtRelay(handle: string): Promise<string[]> {
  const kept = await h.fakes.relay.broker.token?.(INSTALL, handle);
  if (typeof kept !== 'string' || kept === '') throw new Error(`the relay keeps nothing for ${handle}`);
  try {
    const each = Object.values(JSON.parse(kept) as Record<string, unknown>).filter((value): value is string => typeof value === 'string');
    return [kept, ...each];
  } catch {
    return [kept];
  }
}

async function whereHeld(tokens: readonly string[], heard: { answers: readonly string[]; written: string; eventsFrom: number }): Promise<string[]> {
  const found: string[] = [];
  const holds = (text: string) => tokens.some((token) => text.includes(token));
  if (heard.answers.some(holds)) found.push("a tool's answer");
  if (events.slice(heard.eventsFrom).some(holds)) found.push("an event the relay delivered");
  if (holds(heard.written)) found.push('what the process wrote out');
  if (holds(inspect(h.unexpectedErrors, { depth: 8 }))) found.push("an error the harness collected");
  for (const token of tokens) {
    for (const column of await inClear(h, token)) found.push(`a row: ${column}`);
    const kept = await keptSecret(h, 'Acme', token);
    if (kept.sealed > 0 || kept.plain > 0) found.push(`a sealed secret (${kept.sealed}) or a sign-in's row (${kept.plain})`);
  }
  return [...new Set(found)];
}

async function eventsOf(type: string, id: string): Promise<Record<string, unknown>[]> {
  const { rows } = await h.pools.admin.query<{ data: Record<string, unknown> }>("SELECT data FROM outbox_events WHERE kind = 'business' AND event_type = $1 AND data::text LIKE '%' || $2 || '%' ORDER BY seq", [type, id]);
  return rows.map((row) => row.data);
}

const connectChannel = (who: string, channel: 'whatsapp' | 'facebook' | 'instagram', name: string, code: string, extra: Record<string, unknown> = {}) =>
  rest(h, who).call('channel-accounts.connect', { channel, name, credentials: { code }, ...extra });
const channelAccounts = async () => ok<{ channelAccounts: ChannelAccount[] }>(await rest(h, OWNER).call('channel-accounts.list', { includeDisconnected: true }), 'listing Channel accounts').channelAccounts;
const socialAccounts = async () => ok<{ accounts: SocialAccount[] }>(await rest(h, ADMIN).call('social-accounts.list', {}), 'listing social accounts').accounts;

describe('the token never reaches the install', () => {
  it("a WhatsApp number and a Page with its Instagram account connect, take a message and send one through the relay; what the relay keeps for them is in no answer, event, row, sealed secret or output of the install, and each account's sealed key is its handle", async () => {
    const answers: string[] = [];
    const eventsFrom = events.length;
    const at = h.fakes.relay.calls.length;
    const before = directions().length;
    const asked = async (who: string, tool: string, input: unknown): Promise<Outcome> => {
      const outcome = await rest(h, who).call(tool, input);
      answers.push(JSON.stringify(outcome));
      return outcome;
    };
    const number = fresh('Relay number');
    const page = fresh('Relay Page');
    const gram = fresh('Relay Gram');
    const { out, written } = await listening(async () => {
      const wa = ok<{ connected: ChannelAccount[] }>(await asked(ADMIN, 'channel-accounts.connect', { channel: 'whatsapp', name: number, credentials: { code: h.fakes.whatsapp.signIn({ name: number, address: phone() }) } }), 'connecting the number').connected;
      const fb = ok<{ connected: ChannelAccount[] }>(
        await asked(ADMIN, 'channel-accounts.connect', { channel: 'facebook', name: page, includeLinked: true, credentials: { code: h.fakes.facebook.signIn({ name: page, linked: [{ name: gram, kind: 'professional' }] }) } }),
        'connecting the Page with its Instagram account',
      ).connected;
      const replies: { network: 'whatsapp' | 'instagram'; body: string }[] = [];
      for (const [network, account] of [['whatsapp', number], ['instagram', gram]] as const) {
        const body = fresh(`hello on ${network}`);
        const result = await h.fakes[network].receive({ account, from: network === 'whatsapp' ? phone() : `person-${fresh('p').slice(-8)}`, body });
        expect(result.status, `the ${network} message`).toBe(200);
        const [row] = await stored(h, body);
        expect(row, `the ${network} message is stored`).toBeDefined();
        const reply = fresh(`reply on ${network}`);
        ok(await asked(SAM, 'conversations.send', { conversationId: row?.conversation_id, body: reply }), `replying on ${network}`);
        replies.push({ network, body: reply });
      }
      await settle();
      await poll(async () => (replies.every((reply) => h.fakes[reply.network].sent.some((s) => s.body === reply.body)) ? true : (await settle(), null)), 'both replies reaching their network', 60_000);
      for (const account of [...wa, ...fb]) await asked(ADMIN, 'channel-accounts.get', { id: account.id });
      await asked(ADMIN, 'channel-accounts.list', {});
      await asked(ADMIN, 'channel-accounts.sign-in-link', { channel: 'whatsapp' });
      return { wa, fb, replies };
    });
    const made = directions().slice(before);
    expect(made.map((d) => [d.network, d.installId, d.subAccountId, d.accounts.length])).toEqual([
      ['messaging.whatsapp', INSTALL, h.world.subAccount('Acme').id, 1],
      ['messaging.facebook', INSTALL, h.world.subAccount('Acme').id, 2],
    ]);
    expect(out.fb.map((a) => a.channel).sort()).toEqual(['facebook', 'instagram']);
    const tokens = (await Promise.all(made.map((d) => keptAtRelay(d.handle)))).flat();
    expect(tokens.length).toBeGreaterThanOrEqual(5);
    for (const d of made) expect(await sealedHandles(h, 'Acme', d.handle), `sealed secrets holding ${d.network}'s handle`).toBe(d.accounts.length);
    expect(await whereHeld(tokens, { answers, written, eventsFrom })).toEqual([]);
    expect(answers.filter((answer) => made.some((d) => answer.includes(d.handle)))).toEqual([]);
    for (const reply of out.replies) expect(h.fakes[reply.network].sent.filter((s) => s.body === reply.body), `the reply on ${reply.network}`).toHaveLength(1);
    expect(events.length - eventsFrom).toBeGreaterThanOrEqual(2);
    const calls = relayed(at);
    expect(calls.filter((c) => c.startsWith('relay.sign-in.'))).toEqual(['relay.sign-in.start:200', 'relay.sign-in.finish:200', 'relay.sign-in.start:200', 'relay.sign-in.finish:200']);
    expect(calls.filter((c) => /^send\.(whatsapp|instagram)\.send:200$/.test(c)).sort()).toEqual(['send.instagram.send:200', 'send.whatsapp.send:200']);
    expect(h.fakes.relay.calls.slice(at).filter((c) => c.seam?.startsWith('send.') && c.method === 'send').every((c) => c.ran)).toBe(true);
  }, 600_000);

  it("a social account connects and a post is published through the relay; the network's token is in no answer, event, row, sealed secret or output of the install, and the account's sealed reference is its handle", async () => {
    const answers: string[] = [];
    const eventsFrom = events.length;
    const at = h.fakes.relay.calls.length;
    const before = directions().length;
    const asked = async (who: string, tool: string, input: unknown): Promise<Outcome> => {
      const outcome = await rest(h, who).call(tool, input);
      answers.push(JSON.stringify(outcome));
      return outcome;
    };
    const made = h.fakes.marketing.social.account({ name: fresh('Relay page') });
    const text = fresh('Fresh bread');
    const { out, written } = await listening(async () => {
      const account = ok<{ accounts: SocialAccount[] }>(await asked(ADMIN, 'social-accounts.connect', { network: 'fake-social', code: made.code }), 'connecting the page').accounts[0];
      const post = ok<{ id: string }>(await asked(SAM, 'social.posts.create', { accountIds: [account?.id], text }), 'drafting a post');
      ok(await asked(SAM, 'social.posts.publish', { id: post.id }), 'publishing it');
      await h.clock.advance(60_000);
      await asked(SAM, 'social.posts.get', { id: post.id });
      await asked(ADMIN, 'social-accounts.get', { id: account?.id });
      await asked(ADMIN, 'social-accounts.list', {});
      await h.clock.advance(20 * 60_000);
      return { account, post };
    });
    const direction = directions().slice(before);
    expect(direction.map((d) => [d.network, d.subAccountId, d.accounts.map((a) => a.ref)])).toEqual([['social.fake-social', h.world.subAccount('Acme').id, [made.ref]]]);
    const handle = direction[0]?.handle ?? '';
    const tokens = await keptAtRelay(handle);
    expect(tokens[0]).toMatch(/^stok-/);
    expect(await sealedHandles(h, 'Acme', handle)).toBe(1);
    expect(await whereHeld(tokens, { answers, written, eventsFrom })).toEqual([]);
    expect(answers.filter((answer) => answer.includes(handle))).toEqual([]);
    expect(h.fakes.marketing.social.posts(made.ref).filter((p) => p.text === text)).toHaveLength(1);
    const calls = relayed(at);
    expect(calls.slice(0, 3)).toEqual(['relay.sign-in.start:200', 'page.open:302', 'relay.sign-in.finish:200']);
    expect(calls.filter((c) => c.startsWith('send.social.send'))).toEqual(['send.social.send:200']);
    expect(calls.filter((c) => c.startsWith('marketing.social.fake-social.posts')).length, calls.join(', ')).toBeGreaterThan(0);
    expect(out.account?.status).toBe('connected');
  }, 600_000);
});

describe('the direction', () => {
  it('a connect whose person did not agree at the relay is refused and changes nothing: no account, no key, no event, and nothing kept at the relay', async () => {
    const before = { directions: directions().length, channels: (await channelAccounts()).length, social: (await socialAccounts()).length };
    const recorded = [await directionEvents('channel-accounts.direction.recorded'), await directionEvents('marketing.social-account.direction.recorded')];
    const at = h.fakes.relay.calls.length;
    const name = fresh('Never agreed');
    const page = h.fakes.marketing.social.account({ name: fresh('Never agreed page') });
    h.fakes.relay.refuseDirection();
    let number: Outcome;
    let social: Outcome;
    try {
      number = await connectChannel(ADMIN, 'whatsapp', name, h.fakes.whatsapp.signIn({ name, address: phone() }));
      social = await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social', code: page.code });
    } finally {
      h.fakes.relay.refuseDirection(false);
    }
    expect(number.ok ? 'connected' : number.error.code, said(number)).toBe('invalid_input');
    expect(social.ok ? 'connected' : social.error.code, said(social)).toBe('invalid_input');
    expect(relayed(at)).toEqual(['relay.sign-in.start:200', 'page.open:302', 'relay.sign-in.start:200', 'page.open:302']);
    expect({ directions: directions().length, channels: (await channelAccounts()).length, social: (await socialAccounts()).length }).toEqual(before);
    expect([await directionEvents('channel-accounts.direction.recorded'), await directionEvents('marketing.social-account.direction.recorded')]).toEqual(recorded);
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM channel_accounts WHERE name = $1", [name]);
    expect(rows[0]?.n).toBe(0);
    expect((await connectChannel(ADMIN, 'whatsapp', name, h.fakes.whatsapp.signIn({ name, address: phone() }))).ok).toBe(true);
    expect((await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social', code: h.fakes.marketing.social.approve([page.ref]).code })).ok).toBe(true);
    expect(directions().length).toBe(before.directions + 2);
  }, 300_000);

  async function directionEvents(type: string): Promise<number> {
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE kind = 'business' AND event_type = $1", [type]);
    return rows[0]?.n ?? 0;
  }

  it("a Channel account connected through the relay records the direction in the connect's own entry: who connected it, the wording's version, and when the person agreed at the relay", async () => {
    const page = fresh('Directed Page');
    const gram = fresh('Directed Gram');
    const events0 = await directionEvents('channel-accounts.direction.recorded');
    const from = h.clock.now();
    const out = ok<{ connected: ChannelAccount[] }>(await connectChannel(ADMIN, 'facebook', page, h.fakes.facebook.signIn({ name: page, linked: [{ name: gram, kind: 'professional' }] }), { includeLinked: true }), 'connecting the Page');
    const direction = directions().at(-1);
    const agreedAt = Date.parse(direction?.givenAt ?? '');
    expect(agreedAt).toBeGreaterThanOrEqual(from);
    expect(agreedAt).toBeLessThanOrEqual(h.clock.now());
    expect(out.connected).toHaveLength(2);
    const admin = h.world.user(ADMIN).id;
    for (const account of out.connected) {
      expect(await eventsOf('channel-accounts.direction.recorded', account.id), account.channel).toEqual([{ channelAccountId: account.id, version: direction?.version, givenAt: direction?.givenAt, by: admin }]);
    }
    expect(await directionEvents('channel-accounts.direction.recorded')).toBe(events0 + 2);
    const { rows } = await h.pools.admin.query<{ action: string; principal_kind: string; principal_id: string }>(
      `SELECT l.action, l.principal_kind, l.principal_id FROM outbox_events e JOIN activity_log l ON l.account_id = e.account_id AND l.id = e.activity_id
        WHERE e.kind = 'business' AND e.event_type = 'channel-accounts.direction.recorded' AND e.data::text LIKE '%' || $1 || '%'`,
      [out.connected[0]?.id ?? ''],
    );
    expect(rows).toEqual([{ action: 'channel-accounts.connect', principal_kind: 'user', principal_id: admin }]);
  }, 300_000);

  it('regression: signing in again through the relay to a Channel account already connected and healthy here is no error: the account takes the new handle, the earlier connection ends at the relay, the direction given again is recorded with who signed in again, and the account goes on sending', async () => {
    const page = fresh('Signed in twice');
    const first = ok<{ connected: ChannelAccount[] }>(await connectChannel(ADMIN, 'facebook', page, h.fakes.facebook.signIn({ name: page })), 'connecting the Page');
    const id = first.connected[0]?.id ?? '';
    const earlier = directions().at(-1);
    const unexpected = h.unexpectedErrors.length;
    const at = h.fakes.relay.calls.length;
    const again = await connectChannel(OWNER, 'facebook', page, h.fakes.facebook.signIn({ name: page }));
    expect(again.ok, said(again)).toBe(true);
    expect(ok<{ connected: ChannelAccount[] }>(again, 'signing in again').connected.map((a) => [a.id, a.status])).toEqual([[id, 'healthy']]);
    expect(h.unexpectedErrors.slice(unexpected)).toEqual([]);
    const latest = directions().at(-1);
    expect(latest?.handle).not.toBe(earlier?.handle);
    expect([await sealedHandles(h, 'Acme', earlier?.handle ?? ''), await sealedHandles(h, 'Acme', latest?.handle ?? '')]).toEqual([0, 1]);
    expect(relayed(at).filter((c) => c.startsWith('relay.sign-in.'))).toEqual(['relay.sign-in.start:200', 'relay.sign-in.finish:200', 'relay.sign-in.disconnect:200']);
    const signIn = relaySignIn(h.fakes.relay.connector);
    expect(await signIn.status({ handle: earlier?.handle ?? '' })).toMatchObject({ state: 'ended', reason: 'disconnected' });
    expect(await signIn.status({ handle: latest?.handle ?? '' })).toMatchObject({ state: 'live' });
    expect(await eventsOf('channel-accounts.direction.recorded', id)).toEqual([
      { channelAccountId: id, version: earlier?.version, givenAt: earlier?.givenAt, by: h.world.user(ADMIN).id },
      { channelAccountId: id, version: latest?.version, givenAt: latest?.givenAt, by: h.world.user(OWNER).id },
    ]);
    const hello = fresh('hello after the second sign-in');
    expect((await h.fakes.facebook.receive({ account: page, from: `person-${fresh('p').slice(-8)}`, body: hello })).status).toBe(200);
    const [row] = await stored(h, hello);
    const reply = fresh('reply after the second sign-in');
    ok(await rest(h, SAM).call('conversations.send', { conversationId: row?.conversation_id, body: reply }), 'replying on the Page');
    await poll(async () => (h.fakes.facebook.sent.some((s) => s.body === reply) ? true : (await settle(), null)), 'the reply reaching the network', 60_000);
    expect(h.fakes.facebook.sent.filter((s) => s.body === reply)).toHaveLength(1);
  }, 300_000);

  it("a social account connected through the relay records the direction for each account of the sign-in: who connected it, the wording's version, and when the person agreed at the relay", async () => {
    const fake = h.fakes.marketing.photos;
    const first = fake.account({ name: fresh('Directed one') });
    const second = fake.account({ name: fresh('Directed two') });
    const out = ok<{ accounts: SocialAccount[] }>(await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-photos', code: fake.approve([first.ref, second.ref]).code }), 'connecting two accounts in one sign-in');
    const direction = directions().at(-1);
    expect([direction?.network, direction?.accounts.map((a) => a.ref)]).toEqual(['social.fake-photos', [first.ref, second.ref]]);
    expect(out.accounts).toHaveLength(2);
    const admin = h.world.user(ADMIN).id;
    for (const account of out.accounts) {
      expect(await eventsOf('marketing.social-account.direction.recorded', account.id), account.name).toEqual([{ accountId: account.id, network: 'fake-photos', version: direction?.version, givenAt: direction?.givenAt, by: `user:${admin}` }]);
    }
    const { rows } = await h.pools.admin.query<{ connected_by: string; n: number }>('SELECT connected_by, count(*)::int AS n FROM social_accounts WHERE id = ANY($1::uuid[]) GROUP BY 1', [out.accounts.map((a) => a.id)]);
    expect(rows).toEqual([{ connected_by: `user:${admin}`, n: 2 }]);
  }, 300_000);

  it('only someone who may change the settings gives it: a User without that right is refused before the relay is asked anything, and an assistant waits for a person', async () => {
    const before = { directions: directions().length, channels: (await channelAccounts()).length, social: (await socialAccounts()).length };
    const at = h.fakes.relay.calls.length;
    const name = fresh('Not Sam\'s to connect');
    const sam = await connectChannel(SAM, 'whatsapp', name, h.fakes.whatsapp.signIn({ name, address: phone() }));
    expect(sam.ok ? 'connected' : sam.error.code, said(sam)).toBe('forbidden');
    const page = h.fakes.marketing.social.account({ name: fresh('Not Sam\'s page') });
    const samSocial = await rest(h, SAM).call('social-accounts.connect', { network: 'fake-social', code: page.code });
    expect(samSocial.ok ? 'connected' : samSocial.error.code, said(samSocial)).toBe('forbidden');
    const birch = await rest(h, 'Birch Admin').call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address: phone() }) } });
    expect(birch.ok ? 'connected' : birch.error.code, said(birch)).not.toBe('connected');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const asks = await assistant.call('channel-accounts.connect', { channel: 'whatsapp', name, credentials: { code: h.fakes.whatsapp.signIn({ name, address: phone() }) } });
    expect(asks.ok ? 'connected' : asks.error.code, said(asks)).toBe('approval_required');
    const asksSocial = await assistant.call('social-accounts.connect', { network: 'fake-social', code: page.code });
    expect(asksSocial.ok ? 'connected' : asksSocial.error.code, said(asksSocial)).toBe('approval_required');
    expect(relayed(at)).toEqual([]);
    expect({ directions: directions().length, channels: (await channelAccounts()).length, social: (await socialAccounts()).length }).toEqual(before);
  }, 300_000);
});

describe("a relay's code and state in the wrong hands", () => {
  const ended = async (handle: string) => (await relaySignIn(h.fakes.relay.connector).status({ handle })).state === 'ended';

  it("a Channel's relay code and state made for Acme, handed in by the same User in Birch, are refused and the code spent: its connection ends at the relay, and in Acme the pair connects nothing after", async () => {
    const acme = h.world.subAccount('Acme').id;
    const name = fresh('Spent Page');
    const state = new URL(h.fakes.metaConnect.signInFor('facebook').authorize({ subAccountId: acme }, null), 'https://app.invalid').searchParams.get('state') ?? '';
    const before = directions().length;
    const code = await relayChannelCode(h.fakes, 'facebook', { code: h.fakes.facebook.signIn({ name, address: fresh('spent-page') }), subAccountId: acme, state });
    const handle = directions().at(-1)?.handle ?? '';
    expect(directions().length).toBe(before + 1);
    const pair = { channel: 'facebook', name, credentials: { code, state } };
    const birch = await rest(h, OWNER, 'Birch').call('channel-accounts.connect', pair);
    expect(birch.ok ? 'connected' : birch.error.code, said(birch)).toBe('invalid_input');
    expect(await ended(handle)).toBe(true);
    const acmeTry = await rest(h, OWNER).call('channel-accounts.connect', pair);
    expect(acmeTry.ok ? 'connected' : acmeTry.error.code, said(acmeTry)).not.toBe('connected');
    expect([(await channelAccounts()).filter((a) => a.name === name).length, directions().length]).toEqual([0, before + 1]);
  }, 300_000);

  it("a social account's relay code and state made for Acme, handed in by a User of Birch, are refused and the code spent: its connection ends at the relay, and in Acme the pair connects nothing after", async () => {
    relaySocialStates(h.fakes, true);
    try {
      const before = directions().length;
      const link = ok<{ signInUrl: string | null }>(await rest(h, ADMIN).call('social-accounts.connect', { network: 'fake-social' }), "asking for the network's sign-in link").signInUrl ?? '';
      expect(new URL(link).origin).toBe(new URL(h.fakes.relay.url).origin);
      const pageName = fresh('Spent social page');
      const made = h.fakes.marketing.social.account({ name: pageName });
      const back = new URL((await h.fakes.relay.fetch(new Request(`${link}&code=${encodeURIComponent(made.code)}`))).headers.get('location') ?? 'https://none.invalid/');
      const pair = { network: 'fake-social', code: back.searchParams.get('code') ?? '', state: back.searchParams.get('state') ?? '' };
      expect(pair.code).not.toBe('');
      const handle = directions().at(-1)?.handle ?? '';
      expect(directions().length).toBe(before + 1);
      const birch = await rest(h, 'Birch Admin', 'Birch').call('social-accounts.connect', pair);
      expect(birch.ok ? 'connected' : birch.error.code, said(birch)).toBe('invalid_input');
      expect(await ended(handle)).toBe(true);
      const acme = await rest(h, ADMIN).call('social-accounts.connect', pair);
      expect(acme.ok ? 'connected' : acme.error.code, said(acme)).not.toBe('connected');
      expect([(await socialAccounts()).filter((a) => a.name === pageName).length, directions().length]).toEqual([0, before + 1]);
    } finally {
      relaySocialStates(h.fakes, false);
    }
  }, 300_000);

  it("regression: a Channel's relay code and state from Owner of Harbor's sign-in link, handed in by another User of the same Sub-account, are refused and the code spent: its connection ends at the relay", async () => {
    const acme = h.world.subAccount('Acme').id;
    const name = fresh('Other User Page');
    const link = ok<{ available: boolean; url: string | null }>(await rest(h, OWNER).call('channel-accounts.sign-in-link', { channel: 'facebook' }), "Owner of Harbor asking for Messenger's sign-in link");
    const state = new URL(link.url ?? '', 'https://app.invalid').searchParams.get('state') ?? '';
    expect(state).not.toBe('');
    const code = await relayChannelCode(h.fakes, 'facebook', { code: h.fakes.facebook.signIn({ name, address: fresh('other-user-page') }), subAccountId: acme, state });
    const handle = directions().at(-1)?.handle ?? '';
    const theirs = await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'facebook', name, credentials: { code, state } });
    expect(theirs.ok ? 'connected' : theirs.error.code, said(theirs)).toBe('invalid_input');
    expect(await ended(handle)).toBe(true);
  }, 300_000);

  it("regression: a social account's relay code and state from Owner of Harbor's sign-in link, handed in by another User of the same Sub-account, are refused and the code spent: its connection ends at the relay", async () => {
    relaySocialStates(h.fakes, true);
    try {
      const link = ok<{ signInUrl: string | null }>(await rest(h, OWNER).call('social-accounts.connect', { network: 'fake-social' }), "Owner of Harbor asking for the network's sign-in link").signInUrl ?? '';
      const made = h.fakes.marketing.social.account({ name: fresh('Other User social page') });
      const back = new URL((await h.fakes.relay.fetch(new Request(`${link}&code=${encodeURIComponent(made.code)}`))).headers.get('location') ?? 'https://none.invalid/');
      const pair = { network: 'fake-social', code: back.searchParams.get('code') ?? '', state: back.searchParams.get('state') ?? '' };
      expect(pair.code).not.toBe('');
      const handle = directions().at(-1)?.handle ?? '';
      const theirs = await rest(h, ADMIN).call('social-accounts.connect', pair);
      expect(theirs.ok ? 'connected' : theirs.error.code, said(theirs)).toBe('invalid_input');
      expect(await ended(handle)).toBe(true);
    } finally {
      relaySocialStates(h.fakes, false);
    }
  }, 300_000);

  it("a client's invite link names no User: the visitor it was sent to opens the network's sign-in from it, and the relay's code with that state connects the account for the Sub-account", async () => {
    relaySocialStates(h.fakes, true);
    try {
      const invite = ok<{ url: string }>(await rest(h, ADMIN).call('social-accounts.invites.create', { email: `client.${Date.now().toString(36)}@example.com` }), 'an invite');
      const token = decodeURIComponent(new URL(invite.url).pathname.split('/').filter(Boolean).at(-1) ?? '');
      const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
      const link = ok<{ signInUrl: string | null }>(await visitor.call('social-accounts.invites.connect', { invite: token, network: 'fake-social' }), "the visitor asking for the network's sign-in link").signInUrl ?? '';
      expect(new URL(link).origin).toBe(new URL(h.fakes.relay.url).origin);
      const pageName = fresh('Invited page');
      const made = h.fakes.marketing.social.account({ name: pageName });
      const back = new URL((await h.fakes.relay.fetch(new Request(`${link}&code=${encodeURIComponent(made.code)}`))).headers.get('location') ?? 'https://none.invalid/');
      const connected = await visitor.call('social-accounts.invites.connect', { invite: token, network: 'fake-social', code: back.searchParams.get('code') ?? '', state: back.searchParams.get('state') ?? '' });
      expect(connected.ok ? 'ok' : connected.error.code, said(connected)).toBe('ok');
      expect((await socialAccounts()).filter((a) => a.name === pageName).map((a) => a.status)).toEqual(['connected']);
    } finally {
      relaySocialStates(h.fakes, false);
    }
  }, 300_000);
});

describe('the networks never offered through a relay', () => {
  async function connectLive(network: string, made: { code: string }): Promise<Outcome> {
    const asked = ok<{ signInUrl: string | null }>(await rest(h, ADMIN).call('social-accounts.connect', { network }), `asking for ${network}'s sign-in link`);
    const link = new URL(asked.signInUrl ?? '');
    expect(link.origin, `${network}'s sign-in link`).not.toBe(new URL(h.fakes.relay.url).origin);
    const state = link.searchParams.get('state');
    return rest(h, ADMIN).call('social-accounts.connect', { network, code: made.code, ...(state === null ? {} : { state }) });
  }

  it("with the relay on for Channels and social, YouTube, X, LinkedIn, Google Business Profile and a Gmail inbox connect with the install's own app and ask the relay nothing; and the relay signs in to none of them", async () => {
    const at = h.fakes.relay.calls.length;
    const before = directions().length;
    const apis = h.fakes.socialApis;
    const outcomes: Record<string, Outcome> = {
      youtube: await connectLive('youtube', apis.youtube.account()),
      x: await connectLive('x', apis.x.account()),
      linkedin: await connectLive('linkedin', apis.linkedin.account()),
      'linkedin-page': await connectLive('linkedin-page', apis.linkedin.account()),
      'google-business': await connectLive('google-business', apis.googleBusiness.account()),
    };
    const box = await mailbox(h, SAM, 'gmail', `sam.relay.${Date.now()}@acme.example`);
    expect(relayed(at)).toEqual([]);
    expect(directions().length).toBe(before);
    for (const [network, outcome] of Object.entries(outcomes)) expect(outcome.ok, `${network}: ${said(outcome)}`).toBe(true);
    expect(box.status).toBe('connected');
    const connected = (await socialAccounts()).filter((a) => Object.keys(outcomes).includes(a.network) && a.status === 'connected');
    expect([...new Set(connected.map((a) => a.network))].sort()).toEqual(Object.keys(outcomes).sort());
    const signIn = relaySignIn(h.fakes.relay.connector);
    const listed = (await signIn.networks()).map((n) => n.name);
    expect(listed.filter((name) => /youtube|linkedin|google|gmail|\.x$|mail/.test(name))).toEqual([]);
    expect(listed.filter((name) => name.startsWith('messaging.')).sort()).toEqual(['messaging.facebook', 'messaging.instagram', 'messaging.whatsapp']);
    for (const name of ['social.youtube', 'social.x', 'social.linkedin', 'social.linkedin-page', 'social.google-business', 'mail.gmail']) {
      await expect(signIn.start({ network: name, subAccountId: h.world.subAccount('Acme').id, returnTo: 'https://hooks.harness.example/social/callback/x', state: 'state-of-the-install' }), name).rejects.toThrow(`This relay does not sign in to ${name}.`);
    }
  }, 600_000);
});
