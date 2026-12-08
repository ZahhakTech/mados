// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { fresh } from './attack-conversations.ts';
import { OWNER, ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;

let h: Harness;
beforeAll(async () => {
  h = await boot({ relay: { prospecting: true, settings: true } });
  ok(await rest(h, OWNER, null).call('relay-connection.get', {}), "reading the install's relay connection");
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }, { operationId: randomUUID() }), "topping up Harbor's Wallet");
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const calls = (at: number) => h.fakes.relay.calls.slice(at).filter((c) => c.seam?.startsWith('prospecting.data.') === true).map((c) => `${c.seam ?? ''}.${c.method ?? ''}:${c.status ?? 'none'}`);
const balance = async (): Promise<number> => {
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  return Number((await new Wallet(h.pools.migrator, defaultConfig()).balance(h.world.account('Harbor').id)).total);
};
const reread = async () => ok(await rest(h, OWNER, null).call('relay-connection.get', {}), 'reading the standing again');
async function bakery(): Promise<{ city: string; prospectId: string }> {
  const city = fresh('Lyon');
  const name = fresh('Northwind Bakery');
  h.fakes.prospects.business({ name, category: 'bakery', city, website: 'https://northwind.example' });
  const found = ok<{ results: { ref: string }[] }>(await rest(h, ADMIN).call('prospects.search', { category: 'bakery', city }), 'searching');
  const ref = found.results[0]?.ref ?? '';
  const made = ok<{ id: string }>(await rest(h, ADMIN).call('prospects.create', { ref }), 'adding the prospect');
  return { city, prospectId: made.id };
}
const search = (city: string) => rest(h, ADMIN).call('prospects.search', { category: 'bakery', city });
const audit = (prospectId: string) => rest(h, ADMIN).call('prospects.audits.run', { prospectId });

describe("prospecting through the relay's vendor", () => {
  it('a search and an audit go through the relay, answer as the provider does, name the relay vendor, and charge the Wallet', async () => {
    const at = h.fakes.relay.calls.length;
    const before = await balance();
    const { city, prospectId } = await bakery();
    const afterSearch = await balance();
    const found = ok<{ provider: string; results: { name: string }[] }>(await search(city), 'searching again');
    const audited = await audit(prospectId);
    const afterAudit = await balance();
    expect({
      provider: found.provider,
      results: found.results.length,
      audit: said(audited).slice(0, 2),
      asked: [...new Set(calls(at))].sort(),
      searchCharged: before - afterSearch > 0,
      auditCharged: afterSearch - afterAudit > 0,
    }).toEqual({ provider: 'relay:fake', results: 1, audit: 'ok', asked: ['prospecting.data.fake.audit:200', 'prospecting.data.fake.search:200'], searchCharged: true, auditCharged: true });
  }, 5 * MINUTE);

  it('with no vendor offered, or one whose seam the relay does not serve, a search and an audit are refused saying so; nothing is asked or charged', async () => {
    const { city, prospectId } = await bakery();
    const outcomes: Record<string, { search: string; audit: string; asked: string[]; charged: number }> = {};
    for (const [label, offered] of [
      ['no vendor', null],
      ['a vendor not served', { vendor: 'elsewhere' }],
    ] as const) {
      h.fakes.relay.standing({ prospecting: offered });
      await reread();
      const at = h.fakes.relay.calls.length;
      const before = await balance();
      const s = said(await search(city));
      const a = said(await audit(prospectId));
      outcomes[label] = { search: s.includes('No business data provider is set up') ? 'refused, saying so' : s, audit: a.includes('No business data provider is set up') ? 'refused, saying so' : a, asked: calls(at), charged: before - (await balance()) };
    }
    h.fakes.relay.standing({ prospecting: { vendor: 'fake' } });
    await reread();
    const none = { search: 'refused, saying so', audit: 'refused, saying so', asked: [], charged: 0 };
    expect(outcomes).toEqual({ 'no vendor': none, 'a vendor not served': none });
  }, 5 * MINUTE);

  it("the relay refusing (402 balance, 403 level) is refused with the relay's reason, and silent with its own words; none is charged", async () => {
    const { city, prospectId } = await bakery();
    const outcomes: Record<string, { search: string; audit: string; charged: number }> = {};
    const cases: [string, () => void, string][] = [
      ['402 balance', () => h.fakes.relay.refuseNext(402, 'The relay balance is empty.', 2, 'balance'), 'The relay did not look it up: The relay balance is empty.'],
      ['403 level', () => h.fakes.relay.refuseNext(403, 'Business data is for Approved installs.', 2, 'level'), 'The relay did not look it up: Business data is for Approved installs.'],
      ['silent', () => h.fakes.relay.down(), 'The relay did not answer, so nothing was looked up or charged here'],
    ];
    for (const [label, arrange, words] of cases) {
      const before = await balance();
      arrange();
      const s = said(await search(city));
      const a = said(await audit(prospectId));
      h.fakes.relay.down(false);
      outcomes[label] = { search: s.includes(words) ? 'refused with its words' : s, audit: a.includes(words) ? 'refused with its words' : a, charged: before - (await balance()) };
    }
    const refused = { search: 'refused with its words', audit: 'refused with its words', charged: 0 };
    expect(outcomes).toEqual({ '402 balance': refused, '403 level': refused, silent: refused });
  }, 5 * MINUTE);
});
