// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ARREARS_NOTICE_MS, ARREARS_WARN_MS, campaignMonthItem, fundAt, monthStart, nextMonth } from '@mados/phone';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { withEmptyWallet } from '../src/modules/wallet.ts';
import { ADDRESS, OWNER, bootPhone, buy, carrierAccountOf, eventBody, objects, ok, rest, signed } from './attack-phone.ts';

const DAY = 86_400_000;
const MONTH = 33 * DAY;

let h: Harness;
beforeAll(async () => {
  h = await bootPhone({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Charged {
  op_id: string;
  item: string;
  outcome: string;
  happened_at: Date;
}

async function charged(kind: 'number-month' | 'a2p-campaign-month', id: string): Promise<Charged[]> {
  await h.clock.advance(1_000);
  const { rows } = await h.pools.migrator.query<Charged>(
    'SELECT op_id, item, outcome, happened_at FROM wallet.usage_event WHERE op_id LIKE $1 ORDER BY happened_at, op_id',
    [`phone:${kind}:${id}:%`],
  );
  return rows;
}

describe('a month of the pure helpers', () => {
  it('starts on the same day of each month, a month without that day on its last, which is the day from then on, and counts on from the last one passed', () => {
    expect(monthStart('2026-01-15T10:30:00.000Z', 0).toISOString()).toBe('2026-01-15T10:30:00.000Z');
    expect(monthStart('2026-01-15T10:30:00.000Z', 1).toISOString()).toBe('2026-02-15T10:30:00.000Z');
    expect(monthStart('2026-01-31T10:30:00.000Z', 1).toISOString()).toBe('2026-02-28T10:30:00.000Z');
    expect(monthStart('2026-01-31T10:30:00.000Z', 2).toISOString()).toBe('2026-03-28T10:30:00.000Z');
    expect(monthStart('2026-11-29T00:00:00.000Z', 2).toISOString()).toBe('2027-01-29T00:00:00.000Z');
    expect(nextMonth('2026-01-15T10:30:00.000Z', Date.parse('2026-01-20T00:00:00Z'))).toBe(1);
    expect(nextMonth('2026-01-15T10:30:00.000Z', Date.parse('2026-02-15T10:30:00Z'))).toBe(2);
    expect(nextMonth('2026-01-15T10:30:00.000Z', Date.parse('2026-04-01T00:00:00Z'))).toBe(3);
  });

  it("names a campaign's month by its brand's type, then its use case", () => {
    expect(campaignMonthItem('sole-proprietor', 'customer-care')).toBe('a2p.campaign.month.sole-proprietor');
    expect(campaignMonthItem('sole-proprietor', 'charity')).toBe('a2p.campaign.month.sole-proprietor');
    expect(campaignMonthItem('standard', 'low-volume-mixed')).toBe('a2p.campaign.month.low-volume');
    expect(campaignMonthItem('low-volume', 'low-volume-mixed')).toBe('a2p.campaign.month.low-volume');
    expect(campaignMonthItem('standard', 'charity')).toBe('a2p.campaign.month.charity');
    expect(campaignMonthItem('standard', 'emergency')).toBe('a2p.campaign.month.emergency');
    expect(campaignMonthItem('standard', 'marketing')).toBe('a2p.campaign.month.standard');
    expect(campaignMonthItem('standard', 'appointment-reminders')).toBe('a2p.campaign.month.standard');
  });
});

describe("a number's months", () => {
  it('are charged on the day it was bought, month 1, 2 and 3, and stop once it is released', async () => {
    const bought = await buy(h, 'Acme');
    const first = await charged('number-month', bought.id);
    expect(first.map((c) => [c.item, c.outcome]), 'its first month, as it is bought').toEqual([['number.local.month', 'settled']]);

    await h.clock.advance(MONTH);
    const second = await charged('number-month', bought.id);
    expect(second.map((c) => c.item), 'its second month').toEqual(['number.local.month', 'number.local.month']);
    expect(second[1]?.outcome, 'held in the Wallet first, then settled').toBe('settled');

    await h.clock.advance(MONTH);
    const third = await charged('number-month', bought.id);
    expect(third.length, 'its third month').toBe(3);
    const [, m2, m3] = third;
    expect(new Set(third.map((c) => c.op_id)).size).toBe(3);
    expect(m2 && m3 ? m3.happened_at.getUTCMonth() - m2.happened_at.getUTCMonth() : null).toSatisfy((d: number | null) => d === 1 || d === -11);

    ok(await rest(h, OWNER, 'Acme').call('phone-numbers.release', { id: bought.id }), 'releasing it');
    await h.clock.advance(MONTH);
    await h.clock.advance(MONTH);
    expect((await charged('number-month', bought.id)).length, 'nothing more once released, in the trash or gone').toBe(3);
  }, 10 * 60_000);

  it('come again when a released number is restored, as the carrier sells it again', async () => {
    const bought = await buy(h, 'Acme');
    ok(await rest(h, OWNER, 'Acme').call('phone-numbers.release', { id: bought.id }), 'releasing it');
    await h.clock.advance(10 * DAY);
    ok(await rest(h, OWNER, 'Acme').call('phone-numbers.restore', { id: bought.id }), 'restoring it');
    const restored = await charged('number-month', bought.id);
    expect(restored.length, 'its first month, and the month bought again on the restore').toBe(2);
    await h.clock.advance(MONTH);
    expect((await charged('number-month', bought.id)).length, 'and on a month from the restore').toBe(3);
  }, 10 * 60_000);

  it('go on in the Sub-account a number moves to, charged a full month there on the move, as the carrier charges it, and monthly from the move', async () => {
    await buy(h, 'Birch');
    const bought = await buy(h, 'Acme');
    ok(await rest(h, OWNER, null).call('phone-numbers.move', { id: bought.id, toSubAccountId: h.world.subAccount('Birch').id }), 'moving it to Birch');
    await h.clock.advance(MONTH);
    const months = await charged('number-month', bought.id);
    expect(months.length, 'its first month, the month the move is charged, and the month after the move, once each').toBe(3);
    const { rows } = await h.pools.migrator.query<{ sub_account_id: string }>('SELECT sub_account_id::text FROM wallet.usage_event WHERE op_id = ANY ($1::text[])', [months.slice(1).map((m) => m.op_id)]);
    expect(rows.map((r) => r.sub_account_id), 'charged to the Sub-account that holds it now').toEqual([h.world.subAccount('Birch').id, h.world.subAccount('Birch').id]);
  }, 10 * 60_000);

  it("are charged for a pool's numbers alike", async () => {
    const pool = ok<{ numberIds: string[] }>(await rest(h, OWNER, 'Acme').call('number-pools.create', { name: 'Ads pool', size: 1, areaCode: '415', ring: { kind: 'voicemail' } }), 'making a pool');
    const numberId = pool.numberIds[0] ?? '';
    expect((await charged('number-month', numberId)).length, "a pool's first months are the pool's own charge").toBe(0);
    await h.clock.advance(MONTH);
    expect((await charged('number-month', numberId)).map((c) => [c.item, c.outcome]), 'its second month').toEqual([['number.local.month', 'settled']]);
  }, 10 * 60_000);
});

describe("an A2P campaign's months", () => {
  async function approvedBrand(subAccount: string, type: 'standard' | 'sole-proprietor'): Promise<string> {
    const legalName = `${subAccount} ${type} ${Math.random().toString(36).slice(2, 8)} LLC`;
    const phone = '+12025550161';
    const made = ok<{ id: string; status: string }>(
      await rest(h, OWNER, subAccount).call('a2p-brands.create', { type, legalName, ...(type === 'standard' ? { entityType: 'llc', taxId: '12-3456789' } : {}), address: ADDRESS, contact: { name: 'Pat Doe', email: 'pat@baysidedental.example', phone } }),
      `registering a ${type} brand in ${subAccount}`,
    );
    let status = made.status;
    if (status === 'awaiting-code') status = ok<{ status: string }>(await rest(h, OWNER, subAccount).call('a2p-brands.update', { id: made.id, code: h.fakes.carrier.code(phone) }), 'confirming its code').status;
    if (status !== 'approved') await h.fakes.carrier.decide('a2p-brand', 'approved', { subject: legalName });
    return made.id;
  }

  const FILED = ['appointment-reminders', 'customer-care', 'marketing', 'notifications', 'two-factor', 'mixed'];

  async function approvedCampaign(subAccount: string, brandId: string, useCase: string): Promise<string> {
    const filed = FILED.includes(useCase);
    const made = ok<{ id: string; status: string }>(
      await rest(h, OWNER, subAccount).call('a2p-campaigns.create', { brandId, starter: 'customer-care', privacyPolicyUrl: 'https://baysidedental.example/privacy', termsUrl: 'https://baysidedental.example/terms', ...(filed ? { useCase } : {}) }),
      `registering a ${useCase} campaign`,
    );
    if (!filed) await h.pools.admin.query("UPDATE phone.objects SET data = jsonb_set(data, '{useCase}', to_jsonb($2::text)) WHERE id = $1 AND kind = 'campaign'", [made.id, useCase]);
    expect(made.status, 'pending until the carrier approves it').toBe('pending');
    expect((await charged('a2p-campaign-month', made.id)).length, 'no month before the carrier approves it').toBe(0);
    await h.fakes.carrier.decide('a2p-campaign', 'approved', { subject: brandId });
    return made.id;
  }

  it('are charged at approval and monthly, at the item for its type, and stop once the carrier no longer has it approved', async () => {
    const standard = await approvedBrand('Acme', 'standard');
    const sole = await approvedBrand('Birch', 'sole-proprietor');
    const cases = [
      { subAccount: 'Acme', brandId: standard, useCase: 'customer-care', item: 'a2p.campaign.month.standard' },
      { subAccount: 'Acme', brandId: standard, useCase: 'low-volume-mixed', item: 'a2p.campaign.month.low-volume' },
      { subAccount: 'Acme', brandId: standard, useCase: 'charity', item: 'a2p.campaign.month.charity' },
      { subAccount: 'Acme', brandId: standard, useCase: 'emergency', item: 'a2p.campaign.month.emergency' },
      { subAccount: 'Birch', brandId: sole, useCase: 'customer-care', item: 'a2p.campaign.month.sole-proprietor' },
    ];
    const ids: string[] = [];
    for (const c of cases) {
      const id = await approvedCampaign(c.subAccount, c.brandId, c.useCase);
      ids.push(id);
      expect((await charged('a2p-campaign-month', id)).map((m) => [m.item, m.outcome]), `the ${c.useCase} campaign's month at approval`).toEqual([[c.item, 'settled']]);
    }

    await h.clock.advance(MONTH);
    for (const [i, c] of cases.entries()) {
      expect((await charged('a2p-campaign-month', ids[i] ?? '')).map((m) => m.item), `the ${c.useCase} campaign's second month`).toEqual([c.item, c.item]);
    }

    const [stopped] = (await objects(h, 'campaign')).filter((o) => o.id === ids[0]);
    const carrier = await carrierAccountOf(h, 'Acme');
    const posted = await signed(h, carrier, eventBody('review', { kind: 'a2p-campaign', carrierId: String(stopped?.data['ref']), outcome: 'rejected', reason: 'The campaign was deactivated.' }));
    expect(posted.status, 'the carrier withdraws its approval').toBeLessThan(300);
    await h.clock.advance(MONTH);
    expect((await charged('a2p-campaign-month', ids[0] ?? '')).length, 'no month once the carrier no longer has it approved').toBe(2);
    expect((await charged('a2p-campaign-month', ids[1] ?? '')).length, 'another goes on').toBe(3);
  }, 15 * 60_000);
});

describe('a month the Wallet cannot cover', () => {
  type Item = { kind: string; title: string; about: { kind: string; id: string } | null; fix: { url: string | null }; deadline: string | null };
  async function owedItem(numberId: string, shows = true): Promise<Item | undefined> {
    let found: Item | undefined;
    for (let tries = 0; tries < 20; tries++) {
      if (tries > 0) await h.clock.advance(1_000);
      found = ok<{ items: Item[] }>(await rest(h, OWNER, 'Cedar').call('needs-attention.list', {}), 'reading Needs attention').items.find((i) => i.kind === 'phone-fee-owed' && i.about?.id === numberId);
      if ((found !== undefined) === shows) break;
    }
    return found;
  }

  it('is told ahead of the day the carrier bills it, is still charged and kept owed on the day, and the number stays in service', async () => {
    const bought = await buy(h, 'Cedar');
    const from = String((await objects(h, 'number')).find((o) => o.id === bought.id)?.data['monthsFrom']);
    const billed = monthStart(from, 1);
    const accountId = h.world.account('Harbor').id;
    await withEmptyWallet(h.pools.migrator, accountId, async () => {
      await h.clock.advance(fundAt(billed) + 3_600_000 - h.clock.now());
      const due = await owedItem(bought.id);
      expect(due?.title, 'Needs attention asks to fund the Wallet for its month ahead of the day').toContain('Fund the Wallet');
      expect(due?.deadline ? Date.parse(due.deadline) : null, 'by the day the carrier bills it').toBe(billed.getTime());
      expect(due?.fix.url ?? '', "with the Wallet's top-up as its fix").toContain('wallet?topUp=1');
      expect((await charged('number-month', bought.id)).length, 'nothing is charged ahead of the day').toBe(1);

      await h.clock.advance(billed.getTime() + 3_600_000 - h.clock.now());
      const months = await charged('number-month', bought.id);
      expect(months.length, 'its second month is charged all the same').toBe(2);
      expect(['deferred', 'charged', 'charged_late'], 'taken late or kept owed until a top-up').toContain(months[1]?.outcome);
      await h.clock.advance(2 * 3_600_000);
      const owed = await owedItem(bought.id);
      expect(owed?.title, "Needs attention says the number's month is owed").toContain('is owed');
      const listed = ok<{ numbers: { id: string; status: string }[] }>(await rest(h, OWNER, 'Cedar').call('phone-numbers.list', {}), 'listing numbers').numbers;
      expect(listed.find((n) => n.id === bought.id)?.status, 'the number stays in service: nothing is released for it').toBe('active');

      ok(await rest(h, OWNER, 'Cedar').call('phone-numbers.release', { id: bought.id }), 'releasing it');
      expect(await owedItem(bought.id, false), 'the owed month is no longer asked for once the number is released').toBeUndefined();
    });
  }, 10 * 60_000);

  async function cedarNumber(): Promise<{ id: string; billed: Date }> {
    const bought = await buy(h, 'Cedar');
    const from = String((await objects(h, 'number')).find((o) => o.id === bought.id)?.data['monthsFrom']);
    return { id: bought.id, billed: monthStart(from, 1) };
  }
  const statusOf = async (id: string) => (await objects(h, 'number')).find((o) => o.id === id)?.data['status'];
  const items = async () => ok<{ items: Item[] }>(await rest(h, OWNER, 'Cedar').call('needs-attention.list', {}), 'reading Needs attention').items;

  it('owed 30 days, is warned of for 7, by email to the Owners too, and the number is then released, once', async () => {
    const { id, billed } = await cedarNumber();
    const ownerId = h.world.user(OWNER).id;
    const accountId = h.world.account('Harbor').id;
    await withEmptyWallet(h.pools.migrator, accountId, async () => {
      await h.clock.advance(billed.getTime() + 3_600_000 - h.clock.now());
      await h.clock.advance(2 * 3_600_000);
      expect((await owedItem(id))?.title, 'its month is owed').toContain('is owed');

      const warnedBy = billed.getTime() + ARREARS_WARN_MS + 4 * 3_600_000;
      await h.clock.advance(warnedBy - h.clock.now());
      const warned = (await items()).find((i) => i.kind === 'phone-fee-owed' && i.about?.id === id);
      const releaseAt = warned?.deadline ? Date.parse(warned.deadline) : 0;
      expect(releaseAt, '7 days from the warning, issued once the 30 days passed').toBeGreaterThanOrEqual(billed.getTime() + ARREARS_WARN_MS + ARREARS_NOTICE_MS);
      expect(releaseAt).toBeLessThanOrEqual(h.clock.now() + ARREARS_NOTICE_MS);
      expect(warned?.title, 'Needs attention warns of the release').toContain(`will be released on ${new Date(releaseAt).toISOString().slice(0, 10)}`);
      const { rows: mailed } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_inbox WHERE user_id = $1 AND kind = 'phone.fee-overdue' AND record_id = $2", [ownerId, id]);
      expect(Number(mailed[0]?.n), 'the Owner is told by a Notification, emailed as they chose').toBe(1);
      expect(await statusOf(id), 'in service through the warning').toBe('active');

      await h.clock.advance(releaseAt + 3_600_000 - h.clock.now());
      expect(await statusOf(id), 'released for the fee owed too long').toBe('released');
      const now = await items();
      expect(now.some((i) => i.kind === 'phone-fee-released' && i.about?.id === id), 'Needs attention says it was released, and how to get it back').toBe(true);
      expect(await owedItem(id, false), 'the warning is done').toBeUndefined();
      const { rows: told } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_inbox WHERE user_id = $1 AND kind = 'phone.fee-overdue' AND record_id = $2", [ownerId, id]);
      expect(Number(told[0]?.n), 'and the Owner told of the release').toBe(2);

      const months = (await charged('number-month', id)).length;
      await h.clock.advance(20 * 86_400_000);
      expect((await charged('number-month', id)).length, 'no month while released').toBe(months);
      const { rows: again } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_inbox WHERE user_id = $1 AND kind = 'phone.fee-overdue' AND record_id = $2", [ownerId, id]);
      expect(Number(again[0]?.n), 'once').toBe(2);
    });
  }, 15 * 60_000);

  it('topped up meanwhile, is neither warned of nor released', async () => {
    const { id, billed } = await cedarNumber();
    const accountId = h.world.account('Harbor').id;
    await withEmptyWallet(h.pools.migrator, accountId, async () => {
      await h.clock.advance(billed.getTime() + 3_600_000 - h.clock.now());
      await h.clock.advance(2 * 3_600_000);
      expect((await owedItem(id))?.title, 'its month is owed').toContain('is owed');
      ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 50_000_000, currency: 'USD' } }), 'topping up');
      await h.clock.advance(billed.getTime() + ARREARS_WARN_MS + ARREARS_NOTICE_MS + 3_600_000 - h.clock.now());
      expect(await statusOf(id), 'still in service').toBe('active');
      expect(await owedItem(id, false), 'nothing asked for').toBeUndefined();
      const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_inbox WHERE kind = 'phone.fee-overdue' AND record_id = $1", [id]);
      expect(Number(rows[0]?.n), 'nobody warned').toBe(0);
    });
  }, 15 * 60_000);
});
