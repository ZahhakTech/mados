// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { createHmac } from 'node:crypto';
import { RELAY_EVENT_PATH, signRelay } from '@mados/relay';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { RELAY_STRIPE, relayPaymentSecret } from '../src/modules/payments.ts';
import { OWNER, accounts, bootPayments, ok, paidInvoice, rest, usd, type PaymentAccount } from './attack-payments.ts';

const MINUTE = 60_000;
const INSTALL = 'https://install.harness.example';

let h: Harness;
beforeAll(async () => {
  h = await bootPayments({ relay: { payments: true } });
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const relayed = (at: number) => h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'payments.provider.stripe').map((c) => `${c.method ?? '?'}:${c.status ?? 'none'}${c.ran ? '' : ' (not run)'}`);

interface RelayAnswer {
  status: number;
  body: unknown;
}
async function answer(response: Response): Promise<RelayAnswer> {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
  }
  return { status: response.status, body };
}
async function relayEvent(event: unknown, options: { id?: string; key?: { id: string; secret: string } } = {}): Promise<RelayAnswer> {
  const sent = JSON.stringify({ to: 'payments.events.receive', body: typeof event === 'string' ? event : JSON.stringify(event) });
  const request = new Request(`${INSTALL}${RELAY_EVENT_PATH}`, { method: 'POST', headers: signRelay(options.key ?? h.fakes.relay.key, options.id ?? randomUUID(), h.clock.now(), sent), body: sent });
  return answer(await h.api.fetch(request));
}
const providerEvent = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ id: `evt_${randomUUID()}`, type, data, ...extra });
const READY = { ready: true, requirements: [], lossesCarriedBy: 'provider' };

async function snapshot(): Promise<string> {
  const accountRows = await h.pools.admin.query("SELECT id::text, provider, provider_account_id, status, deleted_at IS NOT NULL AS deleted FROM payments.accounts ORDER BY id");
  const events = await h.pools.admin.query('SELECT payment_account, event_id, provider, type, applied FROM payments.events ORDER BY payment_account, event_id');
  return JSON.stringify({ accounts: accountRows.rows, events: events.rows });
}
async function eventsOf(paymentAccountId: string): Promise<{ event_id: string; type: string; applied: boolean }[]> {
  return (await h.pools.admin.query<{ event_id: string; type: string; applied: boolean }>('SELECT event_id, type, applied FROM payments.events WHERE payment_account = $1 ORDER BY received_at', [paymentAccountId])).rows;
}
async function providerAccountOf(id: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ p: string }>('SELECT provider_account_id AS p FROM payments.accounts WHERE id = $1', [id]);
  return rows[0]?.p ?? '';
}

async function relayAccount(subAccount: string, ready = true): Promise<PaymentAccount & { acct: string }> {
  const { account } = ok<{ account: PaymentAccount }>(await rest(h, OWNER, subAccount).call('payments.accounts.connect', { provider: RELAY_STRIPE }), `connecting ${subAccount}'s Payment account through the relay`);
  const acct = await providerAccountOf(account.id);
  if (ready) {
    const readied = await h.fakes.relay.send('payments.events.receive', JSON.stringify({ provider: 'stripe', providerAccountId: acct, payload: providerEvent('account.updated', READY) }));
    if (readied.status !== 200) throw new Error(`the ready event: ${readied.status} ${await readied.text()}`);
  }
  const found = (await accounts(h, subAccount)).find((a) => a.id === account.id);
  if (!found) throw new Error('the connected account is not listed');
  return { ...found, acct };
}

describe('a payment through the relay', () => {
  it("a Payment account is opened through the relay and readied by its event; an invoice paid on its page is charged at the relay's platform for that account and refunded there", async () => {
    const at = h.fakes.relay.calls.length;
    const sentBefore = h.fakes.payments.sent.length;
    const account = await relayAccount('Cedar');
    const { payment } = await paidInvoice(h, { subAccount: 'Cedar', amount: usd(80) });
    const refunded = ok<{ refund: { status: string } }>(await rest(h, OWNER, 'Cedar').call('payments.refunds.create', { paymentId: payment.id, amount: usd(30) }), 'refunding part of it');
    const charges = h.fakes.payments.sent.slice(sentBefore);
    expect({
      account: { provider: account.provider, status: account.status, canTakePayments: account.canTakePayments, acct: account.acct.length > 0 },
      payment: { paymentAccountId: payment.paymentAccountId, status: payment.status, amount: payment.amount },
      charged: charges.filter((c) => c.idempotencyKey?.startsWith('stripe:') === true).map((c) => c.amountMicros),
    }).toEqual({
      account: { provider: RELAY_STRIPE, status: 'ready', canTakePayments: true, acct: true },
      payment: { paymentAccountId: account.id, status: 'succeeded', amount: usd(80) },
      charged: [80_000_000],
    });
    expect(['connect:200', 'charge:200', 'refund:200'].filter((c) => !relayed(at).includes(c)), `the platform's calls the relay ran: ${relayed(at).join(', ')}`).toEqual([]);
    expect(relayed(at).filter((c) => c.endsWith('(not run)')), 'calls the relay refused').toEqual([]);
    expect(refunded.refund.status, 'the refund').not.toBe('failed');
  }, 5 * MINUTE);
});

describe("the relay's payment events", () => {
  let acme: PaymentAccount & { acct: string };
  let birch: PaymentAccount & { acct: string };
  beforeAll(async () => {
    acme = await relayAccount('Acme');
    birch = await relayAccount('Birch');
  }, 5 * MINUTE);

  it("an event for a connected account this install does not hold, or for one of another provider here, is answered as taken and changes nothing", async () => {
    const { account: fake } = ok<{ account: PaymentAccount }>(await rest(h, OWNER, 'Acme').call('payments.accounts.connect', { provider: 'fake' }), "connecting a Payment account of another provider");
    const fakeAcct = await providerAccountOf(fake.id);
    const before = await snapshot();
    const seen = {
      "another install's": await relayEvent({ provider: 'stripe', providerAccountId: `acct_${randomUUID().slice(0, 12)}`, payload: providerEvent('account.updated', { ready: false, requirements: ['external_account'] }) }),
      "one of the fake provider's, here": await relayEvent({ provider: 'stripe', providerAccountId: fakeAcct, payload: providerEvent('account.updated', READY) }),
    };
    expect(seen).toEqual({ "another install's": { status: 200, body: { data: { applied: false } } }, "one of the fake provider's, here": { status: 200, body: { data: { applied: false } } } });
    expect((await snapshot()) === before ? 'unchanged' : await snapshot()).toBe('unchanged');
  }, 5 * MINUTE);

  it("an event for Acme's account whose payload names Birch's connected account is refused and applies to neither; the same for Birch naming Acme", async () => {
    const before = await snapshot();
    const notReady = (acct: string) => providerEvent('account.updated', { ready: false, requirements: ['external_account'] }, { account: acct });
    const seen = {
      "Acme's, naming Birch": (await relayEvent({ provider: 'stripe', providerAccountId: acme.acct, payload: notReady(birch.acct) })).status,
      "Birch's, naming Acme": (await relayEvent({ provider: 'stripe', providerAccountId: birch.acct, payload: notReady(acme.acct) })).status,
    };
    expect(seen).toEqual({ "Acme's, naming Birch": 401, "Birch's, naming Acme": 401 });
    expect((await snapshot()) === before ? 'unchanged' : await snapshot()).toBe('unchanged');
    expect((await accounts(h, 'Acme')).find((a) => a.id === acme.id)?.canTakePayments).toBe(true);
    expect((await accounts(h, 'Birch')).find((a) => a.id === birch.id)?.canTakePayments).toBe(true);
  }, 5 * MINUTE);

  it('a replay changes nothing: the same relay event again is answered as the first, and the same provider event under another relay id is taken as already applied', async () => {
    const id = randomUUID();
    const payload = providerEvent('account.updated', READY);
    const body = { provider: 'stripe', providerAccountId: acme.acct, payload };
    const first = await relayEvent(body, { id });
    const after = await eventsOf(acme.id);
    const again = await relayEvent(body, { id });
    const other = await relayEvent(body);
    const eventId = (JSON.parse(payload) as { id: string }).id;
    expect({ first: first.status, again, otherStatus: other.status, otherApplied: (other.body as { data?: { applied?: boolean } }).data?.applied, events: (await eventsOf(acme.id)).filter((e) => e.event_id === eventId).length }).toEqual({
      first: 200,
      again: first,
      otherStatus: 200,
      otherApplied: false,
      events: 1,
    });
    expect(await eventsOf(acme.id)).toEqual(after);
  }, 5 * MINUTE);

  it('an event naming no account, another provider, or no payload is refused (400) and changes nothing', async () => {
    const before = await snapshot();
    const payload = providerEvent('account.updated', { ready: false, requirements: ['external_account'] });
    const statuses = {
      'no account': (await relayEvent({ provider: 'stripe', payload })).status,
      'an empty account': (await relayEvent({ provider: 'stripe', providerAccountId: '', payload })).status,
      'an account that is no text': (await relayEvent({ provider: 'stripe', providerAccountId: 42, payload })).status,
      'another provider': (await relayEvent({ provider: 'paypal', providerAccountId: acme.acct, payload })).status,
      'no payload': (await relayEvent({ provider: 'stripe', providerAccountId: acme.acct })).status,
      'a payload that is no text': (await relayEvent({ provider: 'stripe', providerAccountId: acme.acct, payload: JSON.parse(payload) as unknown })).status,
      'not JSON': (await relayEvent('{not json')).status,
    };
    expect(statuses).toEqual({ 'no account': 400, 'an empty account': 400, 'an account that is no text': 400, 'another provider': 400, 'no payload': 400, 'a payload that is no text': 400, 'not JSON': 400 });
    expect((await snapshot()) === before ? 'unchanged' : await snapshot()).toBe('unchanged');
  }, 5 * MINUTE);

  it("an event signed with another connection's key changes nothing: another relay key at the event route (401), and, posted straight to the events tool, Acme's account with Birch's secret (401)", async () => {
    const before = await snapshot();
    const notReady = providerEvent('account.updated', { ready: false, requirements: ['external_account'] });
    const otherRelay = await relayEvent({ provider: 'stripe', providerAccountId: acme.acct, payload: notReady }, { key: { id: 'rk_another_install', secret: 'secret-of-another-install' } });
    const sameIdWrongSecret = await relayEvent({ provider: 'stripe', providerAccountId: acme.acct, payload: notReady }, { key: { id: h.fakes.relay.key.id, secret: 'not-the-secret' } });
    const signedForBirch = createHmac('sha256', relayPaymentSecret(birch.acct)).update(notReady, 'utf8').digest('hex');
    const straight: Outcome = await h.anonymous('Harbor Digital').driver('rest').call('payments.events.receive', { provider: RELAY_STRIPE, paymentAccountId: acme.id, payload: notReady, signature: signedForBirch });
    expect({ otherRelay: otherRelay.status, sameIdWrongSecret: sameIdWrongSecret.status, straight: straight.ok ? 'ok' : straight.error.code }).toEqual({ otherRelay: 401, sameIdWrongSecret: 401, straight: 'unauthenticated' });
    expect((await snapshot()) === before ? 'unchanged' : await snapshot()).toBe('unchanged');
  }, 5 * MINUTE);

  it('an event for an account that was disconnected here is taken and changes nothing of it', async () => {
    const gone = await relayAccount('Acme');
    ok(await rest(h, OWNER, 'Acme').call('payments.accounts.disconnect', { id: gone.id }), 'disconnecting it');
    const status = async () => (await h.pools.admin.query<{ status: string }>('SELECT status FROM payments.accounts WHERE id = $1', [gone.id])).rows[0]?.status;
    const before = await status();
    const sent = await relayEvent({ provider: 'stripe', providerAccountId: gone.acct, payload: providerEvent('account.updated', READY) });
    expect({ before, status: sent.status, after: await status() }).toEqual({ before: 'disconnected', status: 200, after: 'disconnected' });
  }, 5 * MINUTE);
});
