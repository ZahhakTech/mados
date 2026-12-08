// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { TenantDatabase } from '@mados/db';
import { createSes, type AwsTransport } from '@mados/email';
import type { LookupResult, SendOptions, SendProvider, SendRequest, SendResult } from '@mados/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarnessDispatcher, type HarnessDispatcher } from '../src/dispatch.ts';
import type { Harness } from '../src/index.ts';
import { channelApp, asApp, bootConversations } from './attack-conversations.ts';
import { OWNER, connectAny, fresh, ok, phone, reply, rest, stored, writes } from './attack-channels.ts';

let h: Harness;
let dispatch: HarnessDispatcher;
let bot: { page: string };
const problems: unknown[] = [];

interface Script {
  send(request: SendRequest, options: SendOptions): Promise<SendResult>;
  lookup(ref: string): Promise<LookupResult>;
  timeoutMs?: number;
  retryWithoutReceipt?: boolean;
}
let script: Script = { send: () => Promise.resolve({ status: 'sent' }), lookup: () => Promise.resolve(false) };
const calls: string[] = [];
const telegram = {
  get timeoutMs() {
    return script.timeoutMs;
  },
  get retryWithoutReceipt() {
    return script.retryWithoutReceipt;
  },
  send(request: SendRequest, options: SendOptions) {
    calls.push(request.ref);
    return script.send(request, options);
  },
  lookup: (ref: string) => script.lookup(ref),
} as SendProvider;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const answersAfter = (ms: number, result: SendResult) => async (_request: SendRequest, options: SendOptions): Promise<SendResult> => {
  if (!options.mayWrite()) return { status: 'not_written' };
  await sleep(ms);
  return result;
};

let failNextTransaction = false;
let failNextFrozenCheck = false;

function flakyDatabase(db: TenantDatabase): TenantDatabase {
  return new Proxy(db, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'withTenantClient') {
        return (...args: unknown[]) => {
          if (failNextTransaction) {
            failNextTransaction = false;
            return Promise.reject(new Error('the connection to the database was lost'));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

function flakySystem(pool: pg.Pool): pg.Pool {
  return new Proxy(pool, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'query') {
        return (...args: unknown[]) => {
          if (failNextFrozenCheck && typeof args[0] === 'string' && args[0].includes('LATERAL (SELECT engine.place_frozen')) {
            failNextFrozenCheck = false;
            return Promise.reject(new Error('the connection to the database was lost'));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

beforeAll(async () => {
  h = await bootConversations({ app: { ...channelApp(), scopes: { conversations: ['view', 'edit', 'send', 'manage-settings'], contacts: ['view', 'create', 'edit'] } } }, { engine: true, dispatch: false });
  dispatch = startHarnessDispatcher({
    system: flakySystem(h.pools.migrator),
    database: flakyDatabase(h.db),
    registry: h.registry,
    permissions: h.workerParts.permissions,
    operations: h.workerParts.operations,
    fakes: h.fakes,
    now: () => h.clock.now(),
    providers: { ...h.workerParts.sendProviders, telegram },
    ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
    onError: (source, error) => problems.push({ source, error }),
  });
  bot = await connectAny(h, 'Acme', 'telegram');
}, 10 * 60_000);

afterAll(async () => {
  await dispatch?.stop();
  await h?.close();
});

async function replied(): Promise<string> {
  const wrote = await writes(h, 'telegram', bot.page);
  return (await reply(h, wrote.row.conversation_id, fresh('See you on Thursday'))).id;
}

async function minutes(n: number, alsoMove?: () => Promise<unknown>): Promise<void> {
  for (let pass = 0; pass < n; pass++) {
    await dispatch.move(60_000);
    await alsoMove?.();
    await dispatch.settle();
  }
}

async function messageRow(id: string): Promise<{ status: string; externalId: string | null; detail: string | null }> {
  const { rows } = await h.pools.admin.query<{ status: string; external_id: string | null; status_detail: string | null }>('SELECT status, external_id, status_detail FROM messages WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw new Error(`no message ${id}`);
  return { status: row.status, externalId: row.external_id, detail: row.status_detail };
}

async function queueState(id: string): Promise<number | null> {
  const { rows } = await h.pools.migrator.query<{ state: number }>('SELECT state FROM engine.dispatch WHERE id = $1', [id]);
  return rows[0]?.state ?? null;
}

const callsFor = (ref: string) => calls.filter((c) => c === ref).length;

describe('a provider whose answer comes after the dispatcher stopped waiting', () => {
  it('regression: a provider that declares no timeout and answers in three seconds is called once, and the message is sent with its id', async () => {
    const id = `tg-${randomUUID()}`;
    script = { send: answersAfter(3_000, { status: 'sent', providerId: id }), lookup: () => Promise.resolve(false) };
    const sent = await replied();
    await dispatch.settle();
    await minutes(30);
    expect(callsFor(sent), 'the provider was called once').toBe(1);
    expect(await messageRow(sent)).toMatchObject({ status: 'sent', externalId: id });
  }, 180_000);

  it("regression: an answer that comes after the provider's own timeout is kept: the send is called once and settles as sent with its id, though the lookup does not see it", async () => {
    const id = `tg-${randomUUID()}`;
    script = { timeoutMs: 500, retryWithoutReceipt: true, send: answersAfter(1_500, { status: 'sent', providerId: id }), lookup: () => Promise.resolve(false) };
    const sent = await replied();
    await dispatch.settle();
    await sleep(2_000);
    await minutes(30);
    expect(callsFor(sent), 'the provider was called once').toBe(1);
    expect(await messageRow(sent)).toMatchObject({ status: 'sent', externalId: id });
  }, 180_000);

  it('regression: a provider answer whose settle call throws is settled again, never sent again', async () => {
    const id = `tg-${randomUUID()}`;
    script = {
      lookup: () => Promise.resolve(false),
      send(_request, options) {
        if (!options.mayWrite()) return Promise.resolve({ status: 'not_written' });
        failNextTransaction = true;
        failNextFrozenCheck = true;
        return Promise.resolve({ status: 'sent', providerId: id });
      },
    };
    const sent = await replied();
    await dispatch.settle();
    await minutes(30);
    failNextTransaction = false;
    failNextFrozenCheck = false;
    expect(callsFor(sent), 'the provider was called once').toBe(1);
    expect(await messageRow(sent)).toMatchObject({ status: 'sent', externalId: id });
  }, 180_000);

  it('regression: a send whose lookup never answers is called once and settles as unknown in time, rather than being looked up for ever', async () => {
    script = { send: answersAfter(0, { status: 'uncertain' }), lookup: () => Promise.resolve(null) };
    const sent = await replied();
    await dispatch.settle();
    for (let pass = 0; pass < 40; pass++) {
      await dispatch.move(5 * 60_000);
      await dispatch.settle();
    }
    expect(callsFor(sent), 'the provider was called once').toBe(1);
    expect(await queueState(sent), 'its outcome is settled as unknown').toBe(1);
  }, 300_000);

  it('regression: a send whose provider fails after the write every time goes again at most once, however often its lookup finds nothing', async () => {
    script = { retryWithoutReceipt: true, send: answersAfter(0, { status: 'uncertain' }), lookup: () => Promise.resolve(false) };
    const sent = await replied();
    await dispatch.settle();
    await minutes(60);
    expect(callsFor(sent), 'the provider was called at most twice').toBeLessThanOrEqual(2);
    expect(await queueState(sent), 'its outcome is settled as unknown').toBe(1);
  }, 300_000);
});

describe("an App's webhook that answers in three seconds", () => {
  it('regression: an event delivery to a receiver that answers in three seconds is posted once and recorded as delivered, not posted again each time it is looked up', async () => {
    const hook = `slow-receiver-${randomUUID()}`;
    h.fakes.hooks.respond(hook, { status: 200, afterMs: 3_000 });
    const made = ok<{ subscription: { id: string } }>(await rest(h, OWNER).call('webhooks.subscriptions.create', { events: ['contact.created'], url: h.fakes.hooks.url(hook) }), 'subscribing');
    ok(await rest(h, OWNER).call('contacts.create', { firstName: 'Grace', email: `grace-${randomUUID().slice(0, 8)}@example.com` }), 'adding a Contact');
    await dispatch.settle();
    await minutes(30);
    expect(h.fakes.hooks.received(hook).length, 'the receiver got the event once').toBe(1);
    const { rows } = await h.pools.migrator.query<{ result: string | null }>(
      `SELECT data->>'result' AS result FROM platform_objects WHERE kind = 'webhook-delivery' AND data->>'subscriptionId' = $1`,
      [made.subscription.id],
    );
    expect(rows.map((r) => r.result)).toEqual(['delivered']);
  }, 180_000);

  it("regression: a reply on an App's Channel whose server answers in three seconds is posted once and shows as sent", async () => {
    const hook = `app-channel-${randomUUID()}`;
    h.fakes.hooks.respond(hook, { status: 200, afterMs: 3_000 });
    const registered = await asApp(h, 'channel-providers.register', { name: fresh('Acme pager'), webhookUrl: h.fakes.hooks.url(hook) });
    if (!registered.ok) throw new Error(`registering the App's Channel: ${JSON.stringify(registered.error)}`);
    const account = (registered.data as { channelAccount: { id: string } }).channelAccount;
    const body = fresh('Is my order ready?');
    const inbound = await asApp(h, 'conversations.inbound.add', { channelAccountId: account.id, from: phone(), body, externalId: fresh('app-msg') });
    if (!inbound.ok) throw new Error(`the App reporting a message: ${JSON.stringify(inbound.error)}`);
    const [row] = await stored(h, body);
    if (!row) throw new Error("the App's message was not stored");
    const sent = (await reply(h, row.conversation_id, fresh('It ships today'))).id;
    await dispatch.settle();
    await minutes(30);
    expect(h.fakes.hooks.received(hook).length, "the App's server got the reply once").toBe(1);
    expect((await messageRow(sent)).status).toBe('sent');
  }, 180_000);
});

describe("SES's answer to SendEmail", () => {
  function ses(sendEmail: () => Promise<Awaited<ReturnType<AwsTransport>>>) {
    const written: string[] = [];
    const transport: AwsTransport = async (call) => {
      if (call.mayWrite && !call.mayWrite()) return { kind: 'not_written' };
      const body = call.body.toString('utf8');
      if (body.includes('Action=GetCallerIdentity')) return { kind: 'answered', answer: { status: 200, headers: {}, body: '<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>' } };
      if (call.path === '/v2/email/outbound-emails') {
        written.push(body);
        return sendEmail();
      }
      return { kind: 'answered', answer: { status: 200, headers: {}, body: '{}' } };
    };
    const adapter = createSes({
      settings: { region: 'us-east-1', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, prefix: 'mados', dkimPrivateKey: 'MIIBkey', receiving: false },
      system: h.pools.migrator,
      zones: { zone: 'mail.example.net', neutralDomain: 'send.mail.example.net', neutralReplyDomain: 'reply.mail.example.net', spfInclude: 'spf.mail.example.net', linkOrigin: 'https://links.mail.example.net' },
      hookBase: 'https://hooks.example.net',
      noticeKey: 'notice-key-for-tests',
      notify: () => Promise.resolve(new Response(null, { status: 200 })),
      transport,
    });
    const provider = adapter.provider;
    script = {
      ...(provider.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs }),
      ...(provider.retryWithoutReceipt === undefined ? {} : { retryWithoutReceipt: provider.retryWithoutReceipt }),
      send: (request, options) => provider.send({ ...request, channel: 'email', from: 'news@baysidedental.example', to: 'ada@example.com', subject: 'Your visit' }, options),
      lookup: (ref) => provider.lookup(ref),
    };
    return written;
  }

  it('regression: an email whose SendEmail is answered in three seconds goes once, sent with the id SES gave it', async () => {
    const written = ses(async () => {
      await sleep(3_000);
      return { kind: 'answered', answer: { status: 200, headers: {}, body: JSON.stringify({ MessageId: 'ses-message-slow' }) } };
    });
    const sent = await replied();
    await dispatch.settle();
    await minutes(30);
    expect(written.length, 'SendEmail was written once').toBe(1);
    expect(await messageRow(sent)).toMatchObject({ status: 'sent', externalId: 'ses-message-slow' });
  }, 180_000);

  it('regression: an email whose SendEmail is answered with a 500 after it was written goes once: its lookup never says it did not go', async () => {
    const written = ses(() => Promise.resolve({ kind: 'answered', answer: { status: 500, headers: {}, body: JSON.stringify({ message: 'Internal failure' }) } }));
    const sent = await replied();
    await dispatch.settle();
    await minutes(60, () => h.pools.migrator.query("UPDATE public.email_ses_sends SET at = at - interval '60 seconds'").catch(() => undefined));
    expect(written.length, 'SendEmail was written once').toBe(1);
    expect(await queueState(sent), 'its outcome is settled as unknown').toBe(1);
  }, 300_000);
});
