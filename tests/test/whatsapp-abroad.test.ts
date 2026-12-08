// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { findProviderConnection } from '@mados/db';
import { channelSendEither } from '@mados/conversations';
import type { SendProvider } from '@mados/engine';
import { metaMessaging, metaWebhook, type MetaMessaging } from '@mados/networks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { startHarnessDispatcher, type HarnessDispatcher } from '../src/dispatch.ts';
import { createFakeHttp, type FakeHttp } from '../src/fakes-http.ts';
import { installMetaGraph, type FakeMetaGraph } from '../src/fakes-meta-graph.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { EVENTS_PATH } from './attack-conversations.ts';
import { ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const OWNER = 'Owner of Harbor';
const TBILISI = '+995 32 2 12 34 56';
const NINO = '+995599123456';

let h: Harness;
let http: FakeHttp;
let graph: FakeMetaGraph;
let messaging: MetaMessaging;
let dispatch: HarnessDispatcher;
let front: { fetch(request: Request): Promise<Response> };
const problems: unknown[] = [];
const noRelay: SendProvider = { send: () => Promise.resolve({ status: 'refused', reason: 'No relay here.' }), lookup: () => Promise.resolve(false) };

let number: { id: string; display: string };
let waba: string;
let token: string;
let accountId: string;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, dispatch: false });
  http = createFakeHttp();
  graph = installMetaGraph(http);
  messaging = metaMessaging({ app: graph.app, network: http, system: h.pools.migrator, pinKey: randomBytes(32), onError: (error) => problems.push(error) });
  const real = messaging.connectors.whatsapp;
  h.fakes.whatsapp.connectThrough((credentials, options) => real.connect(credentials, options));
  const host = h.world.brands[0]?.host ?? 'localhost';
  front = metaWebhook({
    app: graph.app,
    verifyToken: 'acme-verify',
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
    providers: { ...h.workerParts.sendProviders, whatsapp: meta },
    ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
    onError: (source, error) => problems.push({ source, error }),
  });
  const signedIn = graph.whatsAppSignIn({ numbers: [{ display: TBILISI, name: 'Tbilisi Smile Dental', nameStatus: 'PENDING_REVIEW', quality: 'GREEN', limit: 'TIER_250' }], verification: 'not_verified' });
  const n = signedIn.numbers[0];
  if (!n) throw new Error('the fake Graph signed in no WhatsApp number');
  number = n;
  waba = signedIn.waba;
  token = signedIn.token;
  const connected = ok<{ connected: { id: string }[] }>(await rest(h, ADMIN).call('channel-accounts.connect', { channel: 'whatsapp', credentials: { code: signedIn.code } }), 'connecting the Georgian number');
  accountId = connected.connected[0]?.id ?? '';
}, 10 * 60_000);

afterAll(async () => {
  await dispatch?.stop();
  await h?.close();
});

const seconds = (ms: number) => Math.floor(ms / 1000);

async function meta(body: unknown): Promise<number> {
  const signed = graph.webhook(body);
  const answer = await front.fetch(new Request('https://hooks.baysidedental.example/meta/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signed.signature }, body: signed.body }));
  return answer.status;
}

const onNumber = (value: Record<string, unknown>) => ({ object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: number.display, phone_number_id: number.id }, ...value } }] }] });
const onAccount = (field: string, value: Record<string, unknown>) => ({ object: 'whatsapp_business_account', entry: [{ id: waba, time: seconds(h.clock.now()), changes: [{ field, value }] }] });

type Account = { id: string; address: string | null; status: string; quality: { rating: string; messagingLimit: number | null } | null; standing: { nameStatus: string | null; nameRejection: string | null; businessVerification: string | null } | null };
async function account(): Promise<Account> {
  const all = ok<{ channelAccounts: Account[] }>(await rest(h, ADMIN).call('channel-accounts.list', { channel: 'whatsapp' }), 'listing the WhatsApp accounts');
  const found = all.channelAccounts.find((a) => a.id === accountId);
  if (!found) throw new Error('the Georgian number is not listed');
  return found;
}

type Template = { id: string; name: string; language: string; status: string; rejectionReason: string | null; category: string };
async function template(name: string, language: string): Promise<Template> {
  const all = ok<{ templates: Template[] }>(await rest(h, ADMIN).call('whatsapp-templates.list', { channelAccountId: accountId }), 'listing templates');
  const found = all.templates.find((t) => t.name === name && t.language === language);
  if (!found) throw new Error(`no template ${name} in ${language}`);
  return found;
}

async function approved(name: string, category: 'marketing' | 'utility', body: string, sample: string): Promise<Template> {
  ok(await rest(h, ADMIN).call('whatsapp-templates.create', { channelAccountId: accountId, name, category, language: 'ka', body, variables: [{ name: '1', sample }] }), `creating ${name}`);
  expect(await meta(onAccount('message_template_status_update', { event: 'APPROVED', message_template_id: Number(randomBytes(4).readUInt32BE(0)), message_template_name: name, message_template_language: 'ka', reason: 'NONE' }))).toBe(200);
  const made = await template(name, 'ka');
  expect(made.status).toBe('approved');
  return made;
}

async function contact(firstName: string, lastName: string, phone: string): Promise<string> {
  return ok<{ id: string }>(await rest(h, ADMIN).call('contacts.create', { firstName, lastName, phone }), `adding ${firstName}`).id;
}

async function consents(contactId: string, phone: string, purpose: string): Promise<void> {
  ok(await rest(h, ADMIN).call('consent.record', { contactId, destination: { phone }, channel: 'whatsapp', purpose, source: 'clinic front desk', wording: 'Yes, message me on WhatsApp about my visits and offers.' }), `recording ${purpose} consent`);
}

async function sent(input: Record<string, unknown>, what: string): Promise<{ id: string; wamid: string; body: Record<string, unknown>; status: string }> {
  const before = graph.messages.length;
  const queued = ok<{ id: string }>(await rest(h, ADMIN).call('conversations.send', input), what);
  await dispatch.settle();
  const written = graph.messages.slice(before);
  expect(written, `${what}: Graph took it once (${JSON.stringify(problems.slice(-2))})`).toHaveLength(1);
  const got = ok<{ status: string }>(await rest(h, ADMIN).call('conversations.messages.get', { id: queued.id }), `reading ${what}`);
  return { id: queued.id, wamid: written[0]?.id ?? '', body: written[0]?.body ?? {}, status: got.status };
}

async function delivered(wamid: string, to: string, pricing: Record<string, unknown>, status: 'delivered' | 'read' = 'delivered'): Promise<void> {
  expect(await meta(onNumber({ statuses: [{ id: wamid, status, timestamp: String(seconds(h.clock.now() + 60_000)), recipient_id: to.replace(/\D/g, ''), pricing }] }))).toBe(200);
}

type Line = { id: string; item: string; units: number; outcome: string; charge: { amountMicros: number } | null };
async function usage(): Promise<Line[]> {
  return ok<{ usage: Line[] }>(await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }), "reading Acme's usage").usage;
}

async function whatsAppLines(atLeast: number): Promise<Line[]> {
  const until = Date.now() + 60_000;
  for (;;) {
    await h.engine?.settle();
    const lines = (await usage()).filter((l) => l.item.startsWith('whatsapp.') && l.outcome !== 'released' && l.units > 0);
    if (lines.length >= atLeast || Date.now() > until) return lines;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function settledLines(): Promise<Line[]> {
  for (let pass = 0; pass < 5; pass++) {
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return whatsAppLines(0);
}

const refusal = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`);

describe('a Georgian business connects its own number', () => {
  it("connects a +995 landline through Embedded Signup: registered with its PIN, its display name in review, its quality, its messaging limit and its business's verification as Meta gives them", async () => {
    const shown = await account();
    expect(shown.address).toBe(`+${TBILISI.replace(/\D/g, '')}`);
    expect(shown.status).toBe('healthy');
    expect(graph.registered.has(number.id), 'the number is registered for the Cloud API').toBe(true);
    expect(graph.subscribed.has(waba), "our app hears the account's webhooks").toBe(true);
    expect(shown.quality).toMatchObject({ rating: 'high', messagingLimit: 250 });
    expect(shown.standing).toMatchObject({ nameStatus: 'pending-review', nameRejection: null, businessVerification: 'not-verified' });
  });

  it("follows Meta's review of the display name: declined with its reason, then approved, the account staying healthy", async () => {
    expect(await meta(onAccount('phone_number_name_update', { display_phone_number: number.display, decision: 'REJECTED', requested_verified_name: 'Best Dentist', rejection_reason: 'The name does not match the business it represents.' }))).toBe(200);
    expect((await account()).standing).toMatchObject({ nameStatus: 'declined', nameRejection: 'The name does not match the business it represents.' });
    expect(await meta(onAccount('phone_number_name_update', { display_phone_number: number.display, decision: 'APPROVED', requested_verified_name: 'Tbilisi Smile Dental' }))).toBe(200);
    const after = await account();
    expect(after.standing).toMatchObject({ nameStatus: 'approved', nameRejection: null, businessVerification: 'not-verified' });
    expect(after.status).toBe('healthy');
  });
});

describe('templates in Georgian', () => {
  it("refuses a language WhatsApp has no code for, naming Georgian's", async () => {
    const outcome = await rest(h, ADMIN).call('whatsapp-templates.create', { channelAccountId: accountId, name: 'visit_reminder', category: 'utility', language: 'ge', body: 'Your visit is tomorrow.' });
    expect(refusal(outcome)).toMatch(/invalid_input/);
    expect(refusal(outcome)).toContain('ka for Georgian');
  });

  it('goes for review in ka with its sample: Meta gets the language, the category and the example', async () => {
    const body = 'გამარჯობა {{1}}! თქვენი ვიზიტი ხვალ 10:00-ზეა.';
    const made = ok<Template>(await rest(h, ADMIN).call('whatsapp-templates.create', { channelAccountId: accountId, name: 'visit_reminder', category: 'utility', language: 'ka', body, variables: [{ name: '1', sample: 'ნინო' }] }), 'creating the reminder');
    expect(made).toMatchObject({ language: 'ka', status: 'pending', category: 'utility' });
    const answer = await messaging.connectors.whatsapp.submitTemplate?.({ account: number.id, key: token, template: { name: 'visit_reminder', language: 'ka', category: 'utility', header: null, body, variables: [{ name: '1', sample: 'ნინო' }], buttons: [], cards: [] } });
    expect(answer).toEqual({ ok: true, status: 'pending', reason: null });
    const submitted = graph.templates.get(`${waba}:visit_reminder:ka`);
    expect(submitted).toMatchObject({ name: 'visit_reminder', language: 'ka', category: 'UTILITY' });
    expect(JSON.stringify(submitted?.['components'])).toContain('ნინო');
  });

  it('shows a template Meta rejected with its reason in plain words and Meta’s own advice', async () => {
    ok(await rest(h, ADMIN).call('whatsapp-templates.create', { channelAccountId: accountId, name: 'winter_offer', category: 'utility', language: 'ka', body: '{{1}}{{2}} ზამთრის ფასდაკლება', variables: [{ name: '1', sample: 'ნინო' }, { name: '2', sample: '20%' }] }), 'creating the offer');
    expect(
      await meta(
        onAccount('message_template_status_update', {
          event: 'REJECTED',
          message_template_id: 1689556908129835,
          message_template_name: 'winter_offer',
          message_template_language: 'ka',
          reason: 'INVALID_FORMAT',
          rejection_info: { reason: 'Your template has parameters placed next to each other (like {{1}}{{2}}) without text or punctuation between them.', recommendation: 'Separate parameters with descriptive text.' },
        }),
      ),
    ).toBe(200);
    const rejected = await template('winter_offer', 'ka');
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectionReason).toContain('not in a form WhatsApp takes');
    expect(rejected.rejectionReason).toContain('placed next to each other');
    expect(rejected.rejectionReason).toContain('Separate parameters with descriptive text.');
    expect(rejected.rejectionReason).not.toContain('INVALID_FORMAT');
  });
});

describe("messages, the 24-hour window and Meta's charges", () => {
  let nino = '';
  beforeAll(async () => {
    nino = await contact('Nino', 'Beridze', NINO);
    await consents(nino, NINO, 'marketing');
  });

  it("sends a Georgian marketing template to a +995 Contact who never wrote; Meta bills the business for it, so the Wallet holds and charges nothing, before or after Meta reports it delivered with its price", async () => {
    const offer = await approved('spring_checkup', 'marketing', 'გამარჯობა {{1}}! გაზაფხულის შემოწმება 20%-ით იაფია.', 'ნინო');
    const message = await sent({ contactId: nino, channel: 'whatsapp', channelAccountId: accountId, templateId: offer.id, variables: { '1': 'ნინო' } }, 'sending the spring offer');
    expect(message.status).toBe('sent');
    expect(message.body).toMatchObject({ to: NINO.slice(1), type: 'template', template: { name: 'spring_checkup', language: { code: 'ka' } } });
    await delivered(message.wamid, NINO, { billable: true, pricing_model: 'PMP', category: 'marketing', type: 'regular' });
    expect((await message_(message.id)).status).toBe('delivered');
    expect(await settledLines(), 'no WhatsApp line in the Wallet').toEqual([]);
  }, 180_000);

  it('refuses a free-form message outside the window, naming the approved templates', async () => {
    const outcome = await rest(h, ADMIN).call('conversations.send', { contactId: nino, channel: 'whatsapp', channelAccountId: accountId, body: 'Are you coming tomorrow?' });
    expect(refusal(outcome)).toContain("WhatsApp's 24-hour window is closed");
    expect(refusal(outcome)).toContain('spring_checkup');
  });

  it("answers Nino's message inside the window for free: Meta's pricing says free_customer_service and the Wallet charges nothing", async () => {
    const wamid = `wamid.in${randomBytes(8).toString('hex')}`;
    expect(await meta(onNumber({ contacts: [{ wa_id: NINO.slice(1), profile: { name: 'Nino' } }], messages: [{ id: wamid, from: NINO.slice(1), timestamp: String(seconds(h.clock.now())), type: 'text', text: { body: 'შეგიძლიათ ხუთშაბათს?' } }] }))).toBe(200);
    const reply = await sent({ contactId: nino, channel: 'whatsapp', channelAccountId: accountId, body: 'დიახ, ხუთშაბათს 11:00-ზე.' }, 'replying inside the window');
    expect(reply.body).toMatchObject({ type: 'text' });
    await delivered(reply.wamid, NINO, { billable: false, pricing_model: 'PMP', category: 'service', type: 'free_customer_service', subtype: 'free_tier' });
    expect((await message_(reply.id)).status).toBe('delivered');
    expect(await settledLines(), 'no WhatsApp line in the Wallet').toEqual([]);
  }, 180_000);

  it('says in plain words why WhatsApp could not deliver a template', async () => {
    const tamar = await contact('Tamar', 'Kapanadze', '+995577654321');
    await consents(tamar, '+995577654321', 'marketing');
    const offer = await template('spring_checkup', 'ka');
    const message = await sent({ contactId: tamar, channel: 'whatsapp', channelAccountId: accountId, templateId: offer.id, variables: { '1': 'თამარ' } }, 'sending Tamar the offer');
    expect(await meta(onNumber({ statuses: [{ id: message.wamid, status: 'failed', timestamp: String(seconds(h.clock.now() + 60_000)), recipient_id: '995577654321', errors: [{ code: 131026, title: 'Message undeliverable', message: 'Message undeliverable', error_data: { details: 'Message Undeliverable.' } }] }] }))).toBe(200);
    const failed = ok<{ status: string; statusDetail: string | null }>(await rest(h, ADMIN).call('conversations.messages.get', { id: message.id }), 'reading the failed offer');
    expect(failed.status).toBe('failed');
    expect(failed.statusDetail).toContain('cannot get WhatsApp messages from this number');
    expect(failed.statusDetail).toContain('131026');
  }, 180_000);

  it("keeps a person's choice to stop marketing on WhatsApp (131050) as their opt-out, so the next offer is blocked", async () => {
    const giorgi = await contact('Giorgi', 'Lomidze', '+995591112233');
    await consents(giorgi, '+995591112233', 'marketing');
    const offer = await template('spring_checkup', 'ka');
    const first = await sent({ contactId: giorgi, channel: 'whatsapp', channelAccountId: accountId, templateId: offer.id, variables: { '1': 'გიორგი' } }, 'sending Giorgi the offer');
    expect(await meta(onNumber({ statuses: [{ id: first.wamid, status: 'failed', timestamp: String(seconds(h.clock.now() + 60_000)), recipient_id: '995591112233', errors: [{ code: 131050, title: 'Unable to deliver the message. This recipient has chosen to stop receiving marketing messages on WhatsApp from your business.' }] }] }))).toBe(200);
    const failed = ok<{ statusDetail: string | null }>(await rest(h, ADMIN).call('conversations.messages.get', { id: first.id }), 'reading the failed offer');
    expect(failed.statusDetail).toContain('turned off marketing messages');
    const before = graph.messages.length;
    const again = ok<{ id: string }>(await rest(h, ADMIN).call('conversations.send', { contactId: giorgi, channel: 'whatsapp', channelAccountId: accountId, templateId: offer.id, variables: { '1': 'გიორგი' } }), 'sending the offer again');
    await dispatch.settle();
    expect(graph.messages.length, 'nothing more goes to Meta').toBe(before);
    expect((await message_(again.id)).status).toBe('blocked');
  }, 180_000);
});

async function message_(id: string): Promise<{ status: string }> {
  return ok<{ status: string }>(await rest(h, ADMIN).call('conversations.messages.get', { id }), 'reading the message');
}

describe('a person Meta names by a business-scoped user id (BSUID)', () => {
  const contactOf = async (externalId: string): Promise<string | null> => (await h.pools.admin.query<{ contact_id: string | null }>('SELECT contact_id FROM messages WHERE external_id = $1', [externalId])).rows[0]?.contact_id ?? null;
  const userId = `GE.${String(Date.now())}${String(randomBytes(3).readUIntBE(0, 3))}`;
  const phone = '995555010203';
  let kept: string | null = null;
  const write = async (from: { phone?: string; userId?: string }, body: string): Promise<string> => {
    const wamid = `wamid.in${randomBytes(8).toString('hex')}`;
    const contact = { profile: { name: 'Ketevan', username: 'keti.smiles' }, ...(from.phone ? { wa_id: from.phone } : {}), ...(from.userId ? { user_id: from.userId } : {}) };
    const message = { id: wamid, timestamp: String(seconds(h.clock.now())), type: 'text', text: { body }, ...(from.phone ? { from: from.phone } : {}), ...(from.userId ? { from_user_id: from.userId } : {}) };
    expect(await meta(onNumber({ contacts: [contact], messages: [message] }))).toBe(200);
    return wamid;
  };

  it('keeps a message that comes with the id alone, no number, on a Contact the id names', async () => {
    const first = await write({ userId }, 'გამარჯობა, ხვალ თავისუფალი ხართ?');
    kept = await contactOf(first);
    expect(kept, `the message was kept (${JSON.stringify(problems.slice(-2))})`).not.toBeNull();
    const handles = await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM channel_handles WHERE channel_account_id = $1 AND handle = $2', [accountId, userId]);
    expect(handles.rows.map((r) => r.contact_id)).toEqual([kept]);
    expect(await contactOf(await write({ userId }, 'კიდევ ერთი კითხვა'))).toBe(kept);
  });

  it('joins the number to the same Contact once Meta gives it with the id, and a later message with the number alone too', async () => {
    expect(kept).not.toBeNull();
    expect(await contactOf(await write({ phone, userId }, 'ჩემი ნომერია ეს'))).toBe(kept);
    expect(await contactOf(await write({ phone }, 'და ახლა მხოლოდ ნომრით'))).toBe(kept);
  });
});
