// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { findProviderConnection } from '@mados/db';
import { channelSendEither } from '@mados/conversations';
import type { SendProvider } from '@mados/engine';
import { metaMessaging, metaWebhook } from '@mados/networks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { startHarnessDispatcher, type HarnessDispatcher } from '../src/dispatch.ts';
import { createFakeHttp, type FakeHttp } from '../src/fakes-http.ts';
import { installMetaGraph, type FakeMetaGraph } from '../src/fakes-meta-graph.ts';
import { boot, type Harness } from '../src/index.ts';
import { EVENTS_PATH } from './attack-conversations.ts';
import { ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const ANSWER_MS = 3_000;

let h: Harness;
let http: FakeHttp;
let graph: FakeMetaGraph;
let dispatch: HarnessDispatcher;
let front: { fetch(request: Request): Promise<Response> };
const problems: unknown[] = [];

const noRelay: SendProvider = { send: () => Promise.resolve({ status: 'refused', reason: 'No relay here.' }), lookup: () => Promise.resolve(false) };

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, dispatch: false });
  http = createFakeHttp();
  graph = installMetaGraph(http);
  const messaging = metaMessaging({ app: graph.app, network: http, system: h.pools.migrator, pinKey: randomBytes(32), onError: (error) => problems.push(error) });
  for (const channel of ['facebook', 'instagram', 'whatsapp'] as const) {
    const real = messaging.connectors[channel];
    h.fakes[channel].connectThrough((credentials, options) => real.connect(credentials, options));
  }
  const host = h.world.brands[0]?.host ?? 'localhost';
  front = metaWebhook({
    app: graph.app,
    verifyToken: 'bayside-verify',
    sends: messaging.sends,
    numbers: messaging.numbers,
    findConnection: (ref) => findProviderConnection(h.pools.app, 'meta', ref),
    deliver: (body, signature) => h.fetch(`https://${host}${EVENTS_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body }),
    onError: (error) => problems.push(error),
  });
  const meta = channelSendEither(messaging.provider, noRelay, () => false);
  dispatch = startHarnessDispatcher({
    system: h.pools.migrator,
    database: h.db,
    registry: h.registry,
    permissions: h.workerParts.permissions,
    operations: h.workerParts.operations,
    fakes: h.fakes,
    now: () => h.clock.now(),
    providers: { ...h.workerParts.sendProviders, whatsapp: meta, facebook: meta, instagram: meta },
    ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
    onError: (source, error) => problems.push({ source, error }),
  });
}, 10 * 60_000);

afterAll(async () => {
  await dispatch?.stop();
  await h?.close();
});

async function meta(body: unknown): Promise<number> {
  const signed = graph.webhook(body);
  const answer = await front.fetch(new Request('https://hooks.baysidedental.example/meta/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signed.signature }, body: signed.body }));
  return answer.status;
}

async function conversationOf(externalId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ conversation_id: string }>('SELECT conversation_id FROM messages WHERE external_id = $1', [externalId]);
  const id = rows[0]?.conversation_id;
  if (id === undefined) throw new Error(`Meta's message ${externalId} was not kept: ${JSON.stringify(problems.slice(-3))}`);
  return id;
}

async function message(id: string): Promise<{ status: string; externalId: string | null }> {
  const { rows } = await h.pools.admin.query<{ status: string; external_id: string | null }>('SELECT status, external_id FROM messages WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw new Error(`no message ${id}`);
  return { status: row.status, externalId: row.external_id };
}

async function reply(input: Record<string, unknown>, what: string, during?: (id: string) => Promise<void>): Promise<{ id: string; sentAs: string | undefined; path: string | undefined; status: string; externalId: string | null }> {
  const before = graph.messages.length;
  const sent = ok<{ id: string }>(await rest(h, ADMIN).call('conversations.send', input), what);
  const handing = dispatch.settle();
  if (during) {
    await expect.poll(() => graph.messages.length, { timeout: ANSWER_MS, interval: 50 }).toBeGreaterThan(before);
    await during(sent.id);
  }
  await handing;
  const written = graph.messages.slice(before);
  expect(written, `${what}: Graph took it once`).toHaveLength(1);
  return { id: sent.id, sentAs: written[0]?.id, path: written[0]?.path, ...(await message(sent.id)) };
}

const later = () => h.clock.now() + 60_000;
const seconds = (ms: number) => Math.floor(ms / 1000);

let page: { id: string; instagram: string };
let number: { id: string; display: string };
let waba: string;

describe("Meta's answer to a send that takes seconds", () => {

  beforeAll(async () => {
    const signedIn = graph.pagesSignIn({ pages: [{ name: 'Bayside Dental', instagram: 'bayside.dental' }] });
    const p = signedIn.pages[0];
    if (!p?.instagram) throw new Error('the fake Graph signed in no Page with an Instagram account');
    page = { id: p.id, instagram: p.instagram };
    ok(await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'facebook', name: 'Bayside Dental', includeLinked: true, credentials: { code: signedIn.code } }), 'connecting the Page and its Instagram account');
    const wa = graph.whatsAppSignIn({ numbers: [{ display: '+1 415 555 0142', name: 'Bayside Dental' }] });
    const n = wa.numbers[0];
    if (!n) throw new Error('the fake Graph signed in no WhatsApp number');
    number = n;
    waba = wa.waba;
    ok(await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'whatsapp', credentials: { code: wa.code } }), 'connecting the WhatsApp number');
    http.slow('graph.facebook.com', ANSWER_MS);
  }, 120_000);

  it('regression: a Messenger reply ({recipient_id, message_id}) is sent with its id, and its delivery and read reports move it on', async () => {
    const person = '7101000000000001';
    const mid = `m_in_${randomBytes(6).toString('hex')}`;
    expect(await meta({ object: 'page', entry: [{ id: page.id, time: h.clock.now(), messaging: [{ sender: { id: person }, recipient: { id: page.id }, timestamp: h.clock.now(), message: { mid, text: 'Hi, can I book a cleaning this week?' } }] }] })).toBe(200);
    const meanwhile: { status: string; statusReason: string | null; statusDetail: string | null }[] = [];
    const sent = await reply({ conversationId: await conversationOf(mid), body: 'Yes: Thursday at 10 works.' }, 'replying on Messenger', async (id) => {
      meanwhile.push(ok<{ status: string; statusReason: string | null; statusDetail: string | null }>(await rest(h, ADMIN).call('conversations.messages.get', { id }), 'reading the reply while Messenger answers'));
    });
    expect(meanwhile[0]).toMatchObject({ status: 'queued', statusReason: 'awaiting-provider' });
    expect(meanwhile[0]?.statusDetail).toContain('Handed to Messenger');
    expect(sent.path).toBe(`/${page.id}/messages`);
    expect(sent).toMatchObject({ status: 'sent', externalId: sent.sentAs });
    expect(ok<{ statusReason: string | null }>(await rest(h, ADMIN).call('conversations.messages.get', { id: sent.id }), 'reading the reply once sent').statusReason).toBeNull();
    expect(await meta({ object: 'page', entry: [{ id: page.id, time: later(), messaging: [{ sender: { id: person }, recipient: { id: page.id }, timestamp: later(), delivery: { mids: [sent.sentAs], watermark: later() } }] }] })).toBe(200);
    expect((await message(sent.id)).status).toBe('delivered');
    expect(await meta({ object: 'page', entry: [{ id: page.id, time: later(), messaging: [{ sender: { id: person }, recipient: { id: page.id }, timestamp: later(), read: { watermark: later() } }] }] })).toBe(200);
    expect((await message(sent.id)).status).toBe('read');
  }, 120_000);

  it('regression: a public reply ({id}) and a private reply ({recipient_id, message_id}) to a Facebook comment are sent with their ids', async () => {
    const comment = `1220${randomBytes(4).toString('hex')}_${randomBytes(4).toString('hex')}`;
    expect(await meta({ object: 'page', entry: [{ id: page.id, time: seconds(h.clock.now()), changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: comment, post_id: `${page.id}_9001`, from: { id: '7101000000000002', name: 'Ada Lovelace' }, message: 'How much is whitening?' } }] }] })).toBe(200);
    const conversationId = await conversationOf(comment);
    const publicly = await reply({ conversationId, body: 'It is 199 USD; message us to book.', reply: 'public' }, 'replying publicly on Facebook');
    expect(publicly.path).toBe(`/${comment}/comments`);
    expect(publicly).toMatchObject({ status: 'sent', externalId: publicly.sentAs });
    const privately = await reply({ conversationId, body: 'Here are this week’s free times.', reply: 'private' }, 'replying privately on Facebook');
    expect(privately.path).toBe(`/${page.id}/messages`);
    expect(privately).toMatchObject({ status: 'sent', externalId: privately.sentAs });
  }, 120_000);

  it('regression: an Instagram direct reply ({recipient_id, message_id}) and a public comment reply ({id}) are sent with their ids', async () => {
    const person = '7101000000000003';
    const mid = `aWdfZAG1_${randomBytes(6).toString('hex')}`;
    expect(await meta({ object: 'instagram', entry: [{ id: page.instagram, time: h.clock.now(), messaging: [{ sender: { id: person }, recipient: { id: page.instagram }, timestamp: h.clock.now(), message: { mid, text: 'Do you take new patients?' } }] }] })).toBe(200);
    const direct = await reply({ conversationId: await conversationOf(mid), body: 'We do: book online any time.' }, 'replying on Instagram');
    expect(direct.path).toBe(`/${page.id}/messages`);
    expect(direct).toMatchObject({ status: 'sent', externalId: direct.sentAs });
    expect(await meta({ object: 'instagram', entry: [{ id: page.instagram, time: later(), messaging: [{ sender: { id: person }, recipient: { id: page.instagram }, timestamp: later(), read: { mid: direct.sentAs } }] }] })).toBe(200);
    expect((await message(direct.id)).status).toBe('read');

    const comment = String(1_790_000_000_000 + randomBytes(4).readUInt32BE(0));
    expect(await meta({ object: 'instagram', entry: [{ id: page.instagram, time: seconds(h.clock.now()), changes: [{ field: 'comments', value: { id: comment, from: { id: '7101000000000004', username: 'grace.h' }, text: 'Open on Saturdays?', media: { id: '1790000000000999' } } }] }] })).toBe(200);
    const publicly = await reply({ conversationId: await conversationOf(comment), body: 'Saturdays 9 to 1.', reply: 'public' }, 'replying publicly on Instagram');
    expect(publicly.path).toBe(`/${comment}/replies`);
    expect(publicly).toMatchObject({ status: 'sent', externalId: publicly.sentAs });
  }, 120_000);

  it('regression: a WhatsApp reply ({messages: [{id}]}) is sent with its id, and its delivery and read statuses move it on', async () => {
    const person = '14155550199';
    const wamid = `wamid.in${randomBytes(8).toString('hex')}`;
    const value = (extra: Record<string, unknown>) => ({ object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: number.display, phone_number_id: number.id }, ...extra } }] }] });
    expect(await meta(value({ contacts: [{ wa_id: person, profile: { name: 'Grace Hopper' } }], messages: [{ id: wamid, from: person, timestamp: String(seconds(h.clock.now())), type: 'text', text: { body: 'Is parking free?' } }] }))).toBe(200);
    const sent = await reply({ conversationId: await conversationOf(wamid), body: 'Yes, behind the building.' }, 'replying on WhatsApp');
    expect(sent.path).toBe(`/${number.id}/messages`);
    expect(sent).toMatchObject({ status: 'sent', externalId: sent.sentAs });
    for (const status of ['delivered', 'read'] as const) {
      expect(await meta(value({ statuses: [{ id: sent.sentAs, status, timestamp: String(seconds(later())), recipient_id: person }] }))).toBe(200);
      expect((await message(sent.id)).status).toBe(status);
    }
  }, 120_000);
});

describe("Facebook's answer to a post that takes seconds", () => {
  it('regression: a post published on a Facebook Page is recorded with its id as it goes, and deleting it removes it from the Page', async () => {
    const admin = rest(h, ADMIN);
    const facebook = h.fakes.socialApis.facebook;
    const account = facebook.account({ name: 'Bayside Dental' });
    const link = ok<{ signInUrl: string }>(await admin.call('social-accounts.connect', { network: 'facebook' }), 'starting the sign-in');
    const state = new URL(link.signInUrl).searchParams.get('state');
    const connected = ok<{ accounts: { id: string }[] }>(await admin.call('social-accounts.connect', { network: 'facebook', code: account.code, state }), 'connecting the Page');
    const post = ok<{ id: string }>(await admin.call('social.posts.create', { accountIds: connected.accounts.map((a) => a.id), text: 'Open late on Thursdays this month.' }), 'drafting the post');
    h.fakes.http.slow('graph.facebook.com', ANSWER_MS);
    try {
      ok(await admin.call('social.posts.publish', { id: post.id }), 'publishing the post');
      let target: { status: string; url: string | null } | undefined;
      for (let pass = 0; pass < 10 && target?.status !== 'published'; pass++) {
        await dispatch.move(6_000);
        await dispatch.settle();
        target = ok<{ targets: { status: string; url: string | null }[] }>(await admin.call('social.posts.get', { id: post.id }), 'reading the post').targets[0];
      }
      expect(target?.status).toBe('published');
      expect(target?.url).toContain('facebook.com');
      expect(facebook.posts(account.ref)).toHaveLength(1);
    } finally {
      h.fakes.http.slow('graph.facebook.com', 0);
    }
    const removed = ok<{ status: string }>(await admin.call('social.posts.delete', { id: post.id }), 'deleting the post');
    expect(removed.status).toBe('removed');
    expect(facebook.posts(account.ref)).toHaveLength(0);
  }, 180_000);
});

describe("Meta's answer that never comes in time", () => {
  const writes = (path: string) => http.requests.filter((r) => r.method === 'POST' && new URL(r.url).pathname.endsWith(path)).length;
  async function halfAnHour(): Promise<void> {
    for (let pass = 0; pass < 30; pass++) {
      await dispatch.move(60_000);
      await h.pools.migrator.query("UPDATE meta_messaging.sends SET asked_at = asked_at - interval '60 seconds'");
      await dispatch.settle();
    }
  }

  it('regression: a reply under a Facebook comment whose answer comes after the dispatcher gave up is written once, never again, and shows as sent, not confirmed', async () => {
    const comment = `1220${randomBytes(4).toString('hex')}_${randomBytes(4).toString('hex')}`;
    expect(await meta({ object: 'page', entry: [{ id: page.id, time: seconds(h.clock.now()), changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: comment, post_id: `${page.id}_9002`, from: { id: '7101000000000005', name: 'Katherine Johnson' }, message: 'Is it open on Sunday?' } }] }] })).toBe(200);
    const conversationId = await conversationOf(comment);
    http.slow('graph.facebook.com', 25_000);
    try {
      const sent = ok<{ id: string }>(await rest(h, ADMIN).call('conversations.send', { conversationId, body: 'Yes, it is! We will send you the details.', reply: 'public' }), 'replying publicly');
      await dispatch.settle();
      await halfAnHour();
      expect(writes(`/${comment}/comments`), 'Graph was asked to post the reply once').toBe(1);
      const after = ok<{ status: string; statusDetail: string | null }>(await rest(h, ADMIN).call('conversations.messages.get', { id: sent.id }), 'reading the reply');
      expect(after.status).toBe('sent');
      expect(after.statusDetail).toContain('did not confirm it in time');
    } finally {
      http.slow('graph.facebook.com', ANSWER_MS);
    }
  }, 300_000);

  it("regression: a Messenger reply Graph answers with its passing error 2 after taking it is written once, and Messenger's echo gives it its id", async () => {
    const person = '7101000000000006';
    const mid = `m_in_${randomBytes(6).toString('hex')}`;
    expect(await meta({ object: 'page', entry: [{ id: page.id, time: h.clock.now(), messaging: [{ sender: { id: person }, recipient: { id: page.id }, timestamp: h.clock.now(), message: { mid, text: 'Can I bring my kids?' } }] }] })).toBe(200);
    const conversationId = await conversationOf(mid);
    const before = writes('/me/messages');
    http.slow('graph.facebook.com', 0);
    try {
      graph.failNext('/me/messages', { status: 500, code: 2, message: 'An unexpected error has occurred. Please retry your request later.' });
      const sent = ok<{ id: string }>(await rest(h, ADMIN).call('conversations.send', { conversationId, body: 'Of course, they are welcome.' }), 'replying on Messenger');
      await dispatch.settle();
      const echoed = `m_${randomBytes(8).toString('hex')}`;
      expect(await meta({ object: 'page', entry: [{ id: page.id, time: later(), messaging: [{ sender: { id: page.id }, recipient: { id: person }, timestamp: later(), message: { is_echo: true, app_id: Number(graph.app.appId), metadata: sent.id, mid: echoed, text: 'Of course, they are welcome.' } }] }] })).toBe(200);
      await halfAnHour();
      expect(writes('/me/messages') - before, 'Graph was asked to send the reply once').toBe(1);
      expect(await message(sent.id)).toMatchObject({ status: 'sent', externalId: echoed });
    } finally {
      http.slow('graph.facebook.com', ANSWER_MS);
    }
  }, 300_000);
});
