// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { RELAY_EVENT_PATH, signRelay } from '@mados/relay';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { RELAY_STRIPE } from '../src/modules/payments.ts';
import { ok, rest, usd } from './attack-payments.ts';

const MINUTE = 60_000;
const HARBOR_OWNER = 'Owner of Harbor';
const JUNIPER_OWNER = 'Owner of Juniper';
const INSTALL = 'https://install.harness.example';

let h: Harness;
beforeAll(async () => {
  h = await boot({ relay: { payments: true, ownPayments: true, settings: true } });
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const platformCalls = (at: number, method: string) => h.fakes.relay.calls.slice(at).filter((c) => c.seam === 'payments.provider.stripe' && c.method === method).length;
const balance = async (account: string): Promise<number> => Number((await new Wallet(h.pools.migrator, defaultConfig()).balance(h.world.account(account).id)).total);
const open = (who = HARBOR_OWNER) => rest(h, who, null).call('relay-payments.open', { label: 'Harbor Digital', country: 'US' });
const topUp = (units: number) => rest(h, JUNIPER_OWNER, null).call('wallet.topups.create', { amount: usd(units) }, { operationId: randomUUID() });
async function kept(): Promise<{ account: string; acct: string }[]> {
  const { rows } = await h.pools.admin.query<{ account: string; acct: string }>("SELECT account_id::text AS account, data->>'providerAccountId' AS acct FROM platform_objects WHERE kind = 'relay-own-payments' AND deleted_at IS NULL ORDER BY id");
  return rows;
}
async function relayEvent(event: unknown, id = randomUUID()): Promise<number> {
  const sent = JSON.stringify({ to: 'payments.events.receive', body: JSON.stringify(event) });
  const response = await h.api.fetch(new Request(`${INSTALL}${RELAY_EVENT_PATH}`, { method: 'POST', headers: signRelay(h.fakes.relay.key, id, h.clock.now(), sent), body: sent }));
  return response.status;
}
const refundReport = (providerAccountId: string, accountId: string, paymentId: string, refundId: string) => ({
  provider: 'stripe',
  providerAccountId,
  payload: JSON.stringify({ id: `evt_${randomUUID()}`, type: 'refund.succeeded', data: { accountId, paymentId, refundId, amountMicros: 10_000_000, currency: 'USD' } }),
});

describe("the install's own payment account at its relay", () => {
  it('before it is opened, a card top-up is refused saying so, and nothing reaches the relay', async () => {
    const at = h.fakes.relay.calls.length;
    const before = await balance('Juniper');
    const out = await topUp(20);
    expect({ refused: !out.ok, says: said(out).includes('not opened yet'), charges: platformCalls(at, 'charge'), balance: (await balance('Juniper')) - before }).toEqual({ refused: true, says: true, charges: 0, balance: 0 });
  }, 5 * MINUTE);

  it("a customer's Owner and an Operator in a customer's Account are refused, and nothing is opened", async () => {
    const at = h.fakes.relay.calls.length;
    const operator = h.operator('Juniper', { approved: false }).access.id;
    const asOperator = (await h.runtime.run('relay-payments.open', { label: 'x' }, { tenant: { accountId: h.world.account('Juniper').id, subAccountId: null, principal: { kind: 'operator', id: operator }, permissionVersion: 1 }, surface: 'web', operationId: randomUUID() })) as Outcome;
    expect({ juniper: said(await open(JUNIPER_OWNER)).split(':')[0], operator: said(asOperator).split(':')[0], connects: platformCalls(at, 'connect'), kept: await kept() }).toEqual({ juniper: 'forbidden', operator: 'forbidden', connects: 0, kept: [] });
  }, 5 * MINUTE);

  it("Harbor's Owner opens it through the relay and it is kept in the install's own Account; asked again it answers that account and opens no other", async () => {
    const at = h.fakes.relay.calls.length;
    const first = await open();
    const again = await open();
    const ids = [first, again].map((o) => (o.ok ? (o.data as { providerAccountId: string }).providerAccountId : said(o)));
    const install = h.world.install?.accountId;
    expect({ connects: platformCalls(at, 'connect'), kept: (await kept()).map((k) => ({ inInstall: k.account === install, acct: k.acct })), sameAnswer: new Set(ids).size }).toEqual({
      connects: 1,
      kept: [{ inInstall: true, acct: ids[0] }],
      sameAnswer: 1,
    });
  }, 5 * MINUTE);

  describe('once opened', () => {
    let paymentId = '';
    let customerAcct = '';
    beforeAll(async () => {
      if ((await kept()).length === 0) ok(await open(), 'opening the account');
      const top = await topUp(50);
      paymentId = top.ok ? (top.data as { topUp: { paymentId: string } }).topUp.paymentId : '';
      ok(await rest(h, HARBOR_OWNER, null).call('wallet.topups.create', { amount: usd(20) }, { operationId: randomUUID() }), "Harbor's top-up");
      const { account } = ok<{ account: { id: string } }>(await rest(h, HARBOR_OWNER, 'Acme').call('payments.accounts.connect', { provider: RELAY_STRIPE }), "connecting Acme's Payment account through the relay");
      customerAcct = (await h.pools.admin.query<{ p: string }>('SELECT provider_account_id AS p FROM payments.accounts WHERE id = $1', [account.id])).rows[0]?.p ?? '';
    }, 5 * MINUTE);

    it("a card top-up is charged through the relay, on the platform, and funds the Wallet", async () => {
      const at = h.fakes.relay.calls.length;
      const before = await balance('Juniper');
      const out = await topUp(30);
      expect({ out: said(out), charges: platformCalls(at, 'charge'), funded: (await balance('Juniper')) - before, first: paymentId !== '' }).toEqual({ out: 'ok', charges: 1, funded: 30_000_000, first: true });
    }, 5 * MINUTE);

    it("a refund the relay reports for the own account takes it back from the Wallet that top-up funded, once; reported naming another Account, or for a customer's connected account, it changes no Wallet", async () => {
      const own = (await kept())[0]?.acct ?? '';
      const juniper0 = await balance('Juniper');
      const harbor0 = await balance('Harbor');
      const statuses = {
        naming_harbor: await relayEvent(refundReport(own, h.world.account('Harbor').id, paymentId, 're_naming_harbor')),
        for_a_customer_account: await relayEvent(refundReport(customerAcct, h.world.account('Juniper').id, paymentId, 're_customer')),
      };
      const untouched = { juniper: (await balance('Juniper')) - juniper0, harbor: (await balance('Harbor')) - harbor0 };
      const report = refundReport(own, h.world.account('Juniper').id, paymentId, 're_real');
      const taken = await relayEvent(report);
      const after = await balance('Juniper');
      const again = await relayEvent(report);
      const underAnotherId = await relayEvent(report);
      expect({ statuses, untouched, taken, change: after - juniper0, again, underAnotherId, afterAgain: (await balance('Juniper')) - after, harbor: (await balance('Harbor')) - harbor0 }).toEqual({
        statuses: { naming_harbor: 200, for_a_customer_account: 200 },
        untouched: { juniper: 0, harbor: 0 },
        taken: 200,
        change: -10_000_000,
        again: 200,
        underAnotherId: 200,
        afterAgain: 0,
        harbor: 0,
      });
    }, 5 * MINUTE);
  });
});

describe('opened twice at once', () => {
  let fresh: Harness;
  beforeAll(async () => {
    fresh = await boot({ relay: { payments: true, ownPayments: true, settings: true } });
  }, 10 * MINUTE);
  afterAll(async () => {
    await fresh?.close();
  });

  it('regression: ten opens at once open one account at the provider, keep one and answer it to each', async () => {
    const at = fresh.fakes.relay.calls.length;
    const answers = await Promise.all(Array.from({ length: 10 }, () => rest(fresh, HARBOR_OWNER, null).call('relay-payments.open', { label: 'Harbor Digital', country: 'US' })));
    const ids = new Set(answers.map((o) => (o.ok ? (o.data as { providerAccountId: string }).providerAccountId : said(o))));
    const { rows } = await fresh.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM platform_objects WHERE kind = 'relay-own-payments' AND deleted_at IS NULL");
    const opened = fresh.fakes.relay.calls.slice(at).filter((c) => c.seam === 'payments.provider.stripe' && c.method === 'connect' && c.ran).length;
    expect({ opened, kept: rows[0]?.n, answers: ids.size }).toEqual({ opened: 1, kept: 1, answers: 1 });
  }, 5 * MINUTE);
});
