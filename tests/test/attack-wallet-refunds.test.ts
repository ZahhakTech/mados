// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { JUNIPER, OWNER as HARBOR_OWNER, ok as aok, rest as arest } from './attack-account.ts';
import { ok, platformEvent, rest, topUp, usd, wallet } from './attack-payments.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const operator = { kind: 'operator' as const, id: 'money-attack' };
const service = () => new Wallet(h.pools.migrator, defaultConfig());

async function juniperTopUp(units: number): Promise<string> {
  const top = ok<{ topUp: { paymentId: string } }>(await rest(h, JUNIPER, null).call('wallet.topups.create', { amount: usd(units) }, { operationId: randomUUID() }), "Juniper's top-up");
  return top.topUp.paymentId;
}

describe('a legal refund', () => {
  it("regression: the provider makes it but does not answer in time: the refund is not taken for a decline, the Wallet is $40 less, and it is refunded once", async () => {
    const juniper = h.world.account('Juniper').id;
    const paymentId = await juniperTopUp(100);
    const before = (await service().balance(juniper)).total;
    const refundsBefore = h.fakes.payments.refunds.length;
    h.fakes.payments.behaveNextRefund('timeout-after-accept');
    const out = await h.operator('Juniper').driver('internal').call('wallet.refunds.legal', { accountId: juniper, paymentId, amount: usd(40), legalReason: 'A regulator ordered it' });
    const after = (await service().balance(juniper)).total;
    const status = out.ok ? (out.data as { status: string }).status : out.error.code;
    expect({ refundedAtProvider: h.fakes.payments.refunds.length - refundsBefore, walletChange: Number(after - before), notTakenForADecline: ['requested', 'paid'].includes(status) }, status).toEqual({
      refundedAtProvider: 1,
      walletChange: -40_000_000,
      notTakenForADecline: true,
    });
  });

  it('regression: retried under its operation after a crash (posted, never sent), it answers as itself, not refused', async () => {
    const juniper = h.world.account('Juniper').id;
    const paymentRef = await juniperTopUp(100);
    const request = { accountId: juniper, amount: 80_000_000n, opId: `refund-legal:crash-${randomUUID()}`, paymentRef, actor: operator, legalReason: 'A regulator ordered it' };
    await service().refundLegal(request);
    const again = await service()
      .refundLegal(request)
      .then(
        (r) => `posted:${r.posted}`,
        (e: unknown) => `refused:${(e as { code?: string }).code ?? String(e)}`,
      );
    expect(again).toBe('posted:false');
  });
});

describe("a refund's late answer", () => {
  it("regression: a late confirmation of a refund already closed is refused, and the other refund's decline still returns its money", async () => {
    const juniper = h.world.account('Juniper').id;
    const paymentRef = await juniperTopUp(100);
    const w = service();
    const a = `refund-legal:A-${randomUUID()}`;
    await w.refundLegal({ accountId: juniper, amount: 10_000_000n, opId: a, paymentRef, actor: operator, legalReason: 'law' });
    await w.refundResult({ accountId: juniper, amount: 10_000_000n, opId: `${a}:paid`, paymentRef, paid: true });
    const b = `refund-legal:B-${randomUUID()}`;
    await w.refundLegal({ accountId: juniper, amount: 20_000_000n, opId: b, paymentRef, actor: operator, legalReason: 'law' });
    const lateA = await w.refundResult({ accountId: juniper, amount: 10_000_000n, opId: `refund-result:fake:evt_${randomUUID()}`, paymentRef, paid: true }).then(
      () => 'applied',
      () => 'refused',
    );
    const bDeclined = await w.refundResult({ accountId: juniper, amount: 20_000_000n, opId: `${b}:failed`, paymentRef, paid: false }).then(
      () => 'returned',
      (e: unknown) => `refused:${(e as { code?: string }).code ?? String(e)}`,
    );
    expect({ lateA, bDeclined }).toEqual({ lateA: 'refused', bDeclined: 'returned' });
  });
});

describe('a dispute', () => {
  it('regression: won, delivered before the dispute itself: the top-up stays in the Wallet', async () => {
    const start = (await wallet(h)).balance.amountMicros;
    const top = ok<{ topUp: { paymentId: string } }>(await topUp(h, usd(100), randomUUID()), 'topping up');
    const data = { paymentId: top.topUp.paymentId, amountMicros: 100_000_000, currency: 'USD' };
    ok(await platformEvent(h, { type: 'dispute.won', data }), 'the dispute won, delivered first');
    ok(await platformEvent(h, { type: 'dispute.created', data: { ...data, feeMicros: 0 } }), 'the dispute, delivered second');
    expect((await wallet(h)).balance.amountMicros - start).toBe(100_000_000);
  });
});

describe('a reservation after a handover', () => {
  it("regression: one of Birch's, expiring after Birch was handed to Juniper, is released on Harbor's slice, and expiry goes on", async () => {
    const harbor = h.world.account('Harbor').id;
    const juniper = h.world.account('Juniper').id;
    const birch = h.world.subAccount('Birch').id;
    ok(await topUp(h, usd(50), randomUUID()), 'Harbor tops up');
    let t = Date.now();
    const w = new Wallet(h.pools.migrator, { ...defaultConfig(), clock: () => new Date(t) });
    await w.openAccount({ accountId: harbor });
    await w.openSubAccount({ accountId: harbor, subAccountId: birch });
    await w.reloadPrices();
    const reserved = await w.reserve({ subAccountId: birch, opId: `op-${randomUUID()}`, item: 'sms.out', units: 1n });
    if (reserved.status === 'refused') throw new Error(`reserving: ${reserved.reason}`);
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [juniper]);
    const offer = aok<{ id: string }>(await arest(h, HARBOR_OWNER).call('handovers.start', { subAccountId: birch, toAccountId: juniper }), 'Harbor offers Birch');
    aok(await arest(h, JUNIPER).call('handovers.accept', { id: offer.id }), 'Juniper accepts Birch');
    t += 20 * 60_000;
    const later = new Wallet(h.pools.migrator, { ...defaultConfig(), clock: () => new Date(t) });
    const expired = await later.expireDue().then(
      (n) => `expired ${n}`,
      (e: unknown) => `threw: ${e instanceof Error ? e.message : String(e)}`,
    );
    const { rows } = await h.pools.migrator.query<{ state: string }>('SELECT state FROM wallet.reservation WHERE id = $1', [reserved.reservationId]);
    expect({ threw: expired.startsWith('threw'), state: rows[0]?.state }, expired).toEqual({ threw: false, state: 'expired' });
  });
});
