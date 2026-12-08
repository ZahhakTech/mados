// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { createTwilio, feesOf, numberPrices, type HttpAnswer, type HttpRequest, type UsageRecordJson } from '@mados/twilio';
import { createClient } from '@mados/twilio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

const sid = (prefix: string) => `${prefix}${randomBytes(16).toString('hex')}`;
const DAY = '2026-11-20';
const FINAL = '2026-11-21T03:00:00+00:00';
const record = (category: string, price: string, more: Partial<UsageRecordJson> = {}): UsageRecordJson => ({ category, count: '1', price, price_unit: 'usd', start_date: DAY, as_of: FINAL, ...more });
const json = (status: number, body: unknown): HttpAnswer => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });

describe("a subaccount's usage records of a day", () => {
  it('come to its fees by kind, leaving out carrier fees, parents, the total and other days', () => {
    const fees = feesOf('AC1', DAY, [
      record('phonenumbers-local', '2.30', { count: '2' }),
      record('phonenumbers-setups', '1.15'),
      record('phonenumbers', '3.45'),
      record('a2p-registration-fees', '56.50', { count: '2' }),
      record('failed-message-processing-fee', '0.003', { count: '3' }),
      record('sms-messages-carrierfees', '0.0035'),
      record('totalprice', '60.00'),
      record('phonenumbers-local', '9.99', { start_date: '2026-11-19' }),
    ]);
    expect(fees).toEqual([
      { account: 'AC1', kind: 'number-month', day: DAY, cost: 3_450_000n, count: 3 },
      { account: 'AC1', kind: 'a2p', day: DAY, cost: 56_500_000n, count: 2 },
      { account: 'AC1', kind: 'failed-messages', day: DAY, cost: 3_000n, count: 3 },
    ]);
  });

  it('report nothing of a kind Twilio lists no record of, and are read again when not up to date past the day', () => {
    expect(feesOf('AC1', DAY, [])).toEqual([]);
    expect(feesOf('AC1', DAY, [record('phonenumbers-mobile', '0', { count: '0' })])).toEqual([{ account: 'AC1', kind: 'number-month', day: DAY, cost: 0n, count: 0 }]);
    expect(() => feesOf('AC1', DAY, [record('a2p-registration-fees', '10.00', { as_of: '2026-11-20T23:00:00+00:00' })])).toThrow(/up to date/);
    expect(() => feesOf('AC1', DAY, [record('a2p-registration-fees', '10.00', { price_unit: 'gbp' })])).toThrow(/not USD/);
  });
});

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('our Twilio adapter', () => {
  const parent = sid('AC');
  const settings = { accountSid: parent, username: parent, password: 'parent-token', isvProfile: sid('BU'), light: null, noticesEmail: null };

  it("reads each subaccount's own usage records of the day, its subaccounts left out, into its fees", async () => {
    const [acme, birch, own] = [sid('AC'), sid('AC'), sid('AC')];
    await h.pools.migrator.query('INSERT INTO twilio.accounts (account_sid, parent_sid) VALUES ($1, $2)', [acme, parent]);
    const birchNumber = `+1415555${String(1000 + Math.floor(Math.random() * 8999))}`;
    await h.pools.migrator.query('INSERT INTO twilio.numbers (number, ref, number_sid, account_sid) VALUES ($1, $2, $2, $3)', [birchNumber, sid('PN'), birch]);
    await h.pools.migrator.query('INSERT INTO twilio.accounts (account_sid, parent_sid) VALUES ($1, $1)', [own]);
    const asked: URL[] = [];
    const usage: Record<string, UsageRecordJson[]> = {
      [acme]: [record('phonenumbers-local', '1.25'), record('a2p-registration-fees', '11.00'), record('totalprice', '12.25')],
      [birch]: [record('phonenumbers-tollfree', '2.20')],
      [own]: [record('phonenumbers-local', '1.15')],
    };
    const transport = (request: HttpRequest): Promise<HttpAnswer> => {
      const url = new URL(request.url);
      asked.push(url);
      const account = /\/Accounts\/(AC[0-9a-f]{32})\/Usage\/Records\/Daily\.json$/.exec(url.pathname)?.[1];
      return Promise.resolve(account === undefined ? json(404, { code: 20404, message: 'not found', status: 404 }) : json(200, { usage_records: usage[account] ?? [], next_page_uri: null }));
    };
    const twilio = createTwilio({
      settings,
      system: h.pools.migrator,
      hookBase: 'https://hooks.baysidedental.example',
      numbersKey: Buffer.alloc(32, 7),
      monthlyPrice: () => 1_150_000,
      findConnection: () => Promise.resolve(null),
      deliver: () => Promise.resolve(new Response(null, { status: 200 })),
      transport,
    });
    const all = await twilio.feesOn(DAY);
    expect(all.some((f) => f.account === own) || asked.some((u) => u.pathname.includes(own)), "a business's own account is never read").toBe(false);
    const fees = all.filter((f) => f.account === acme || f.account === birch);
    expect(fees.sort((a, b) => `${a.account}${a.kind}`.localeCompare(`${b.account}${b.kind}`))).toEqual(
      [
        { account: acme, kind: 'a2p', day: DAY, cost: 11_000_000n, count: 1 },
        { account: acme, kind: 'number-month', day: DAY, cost: 1_250_000n, count: 1 },
        { account: birch, kind: 'number-month', day: DAY, cost: 2_200_000n, count: 1 },
      ].sort((a, b) => `${a.account}${a.kind}`.localeCompare(`${b.account}${b.kind}`)),
    );
    for (const account of [acme, birch]) {
      const u = asked.find((a) => a.pathname === `/2010-04-01/Accounts/${account}/Usage/Records/Daily.json`);
      expect([u?.searchParams.get('StartDate'), u?.searchParams.get('EndDate'), u?.searchParams.get('IncludeSubaccounts')], 'its own records of the day alone').toEqual([DAY, DAY, 'false']);
    }
  });

  it("holds a number's month at Twilio's own price now, asked once in a few hours, and at the book's where Twilio gives none", async () => {
    let asks = 0;
    let down = false;
    let at = Date.parse('2026-11-20T09:00:00Z');
    const transport = (request: HttpRequest): Promise<HttpAnswer> => {
      const url = new URL(request.url);
      if (url.host !== 'pricing.twilio.com') return Promise.resolve(json(404, { code: 20404, message: 'not found', status: 404 }));
      asks++;
      if (down) return Promise.resolve(json(503, { code: 20503, message: 'unavailable', status: 503 }));
      expect(url.pathname).toBe('/v1/PhoneNumbers/Countries/US');
      return Promise.resolve(json(200, { iso_country: 'US', price_unit: 'USD', phone_number_prices: [{ number_type: 'local', base_price: '1.15', current_price: '1.25' }, { number_type: 'toll free', base_price: '2.15', current_price: '2.15' }] }));
    };
    const prices = numberPrices(createClient({ credentials: { accountSid: parent, username: parent, password: 'parent-token' }, transport }), () => at);
    expect(await prices.month('local', 'US'), "Twilio's current price, not its base").toBe(1_250_000);
    expect(await prices.month('toll-free', 'US')).toBe(2_150_000);
    expect(await prices.month('mobile', 'US'), 'a type Twilio gives no price for: the book holds it').toBeNull();
    expect(asks, 'asked once for the country, kept a few hours').toBe(1);
    down = true;
    at += 4 * 3_600_000;
    expect(await prices.month('local', 'US'), 'Twilio down after a few hours: the price it gave last stands').toBe(1_250_000);
    expect(asks).toBe(2);
    expect(await prices.month('toll-free', 'US'), 'and Twilio is not asked again for a few minutes').toBe(2_150_000);
    expect(asks).toBe(2);
  });

  it('asks a country Twilio fails to answer no more than once in a few minutes, holding the book meanwhile', async () => {
    let asks = 0;
    let at = Date.parse('2026-11-20T09:00:00Z');
    const transport = (): Promise<HttpAnswer> => {
      asks++;
      return Promise.resolve(json(503, { code: 20503, message: 'unavailable', status: 503 }));
    };
    const prices = numberPrices(createClient({ credentials: { accountSid: parent, username: parent, password: 'parent-token' }, transport }), () => at);
    expect(await prices.month('local', 'GB'), 'no price: the book holds it').toBeNull();
    expect(await prices.month('mobile', 'GB')).toBeNull();
    expect(asks, 'a search of many numbers asks once').toBe(1);
    at += 6 * 60_000;
    expect(await prices.month('local', 'GB')).toBeNull();
    expect(asks, 'and again after a few minutes').toBe(2);
  });
});
