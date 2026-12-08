// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createClient, twilioRates, type HttpAnswer, type HttpRequest, type ImportedRate, type RatesRead } from '@mados/twilio';
import { stage, type SupplierPricing } from '@mados/wallet';
import { describe, expect, it } from 'vitest';

const PARENT = 'AC00000000000000000000000000000001';
const SECOND = 'AC00000000000000000000000000000002';

const carriers = (names: string[], price: string, types = ['local', 'mobile', 'toll free', 'shortcode']) =>
  names.map((carrier, i) => ({ carrier, mcc: '310', mnc: String(410 + i), prices: types.map((number_type) => ({ number_type, base_price: price, current_price: price })) }));

const ANSWERS: Record<string, unknown> = {
  '/v1/Messaging/Countries/US': {
    country: 'United States',
    iso_country: 'US',
    outbound_sms_prices: carriers(['AT&T Wireless', 'T-Mobile USA, Inc.', 'Verizon Wireless', 'U.S. Cellular', 'Cellcom'], '0.0083'),
    inbound_sms_prices: [
      { number_type: 'local', base_price: '0.0083', current_price: '0.0083' },
      { number_type: 'toll free', base_price: '0.0083', current_price: '0.0083' },
      { number_type: 'shortcode', base_price: '0.0083', current_price: '0.0083' },
    ],
    price_unit: 'USD',
  },
  '/v1/Messaging/Countries/CA': {
    country: 'Canada',
    iso_country: 'CA',
    outbound_sms_prices: carriers(['Bell Mobility', 'Rogers Communications', 'Telus Mobility', 'Freedom Mobile', 'Videotron', 'SaskTel'], '0.0083'),
    inbound_sms_prices: [{ number_type: 'local', base_price: '0.0083', current_price: '0.0083' }],
    price_unit: 'USD',
  },
  '/v1/Messaging/Countries/GB': {
    country: 'United Kingdom',
    iso_country: 'GB',
    outbound_sms_prices: carriers(['Vodafone', 'EE'], '0.0560', ['mobile']),
    inbound_sms_prices: [{ number_type: 'mobile', base_price: '0.0075', current_price: '0.0075' }],
    price_unit: 'USD',
  },
  '/v1/Messaging/Countries/JP': { country: 'Japan', iso_country: 'JP', outbound_sms_prices: carriers(['NTT Docomo'], '0.0790', ['mobile']), inbound_sms_prices: [], price_unit: 'USD' },
  '/v2/Voice/Countries/US': {
    country: 'United States',
    iso_country: 'US',
    outbound_prefix_prices: [
      { origination_prefixes: ['ALL'], destination_prefixes: ['1'], friendly_name: 'United States', base_price: '0.0140', current_price: '0.0140' },
      { origination_prefixes: ['ALL'], destination_prefixes: ['1907'], friendly_name: 'United States - Alaska', base_price: '0.0945', current_price: '0.0945' },
      { origination_prefixes: ['ALL'], destination_prefixes: ['1808'], friendly_name: 'United States - Hawaii', base_price: '0.0140', current_price: '0.0140' },
    ],
    inbound_call_prices: [
      { number_type: 'local', base_price: '0.0085', current_price: '0.0085' },
      { number_type: 'toll free', base_price: '0.0220', current_price: '0.0220' },
    ],
    price_unit: 'USD',
  },
  '/v2/Voice/Countries/DE': {
    country: 'Germany',
    iso_country: 'DE',
    outbound_prefix_prices: [
      { origination_prefixes: ['ALL'], destination_prefixes: ['49'], friendly_name: 'Germany', base_price: '0.0300', current_price: '0.0300' },
      { origination_prefixes: ['49'], destination_prefixes: ['4915', '4916', '4917'], friendly_name: 'Germany - Mobile', base_price: '0.0800', current_price: '0.0800' },
      { origination_prefixes: ['ALL'], destination_prefixes: ['4915', '4916', '4917'], friendly_name: 'Germany - Mobile', base_price: '0.2000', current_price: '0.2000' },
      { origination_prefixes: ['49'], destination_prefixes: ['49800'], friendly_name: 'Germany - Toll Free', base_price: '0.0500', current_price: '0.0500' },
      { origination_prefixes: ['33', '34'], destination_prefixes: ['49800'], friendly_name: 'Germany - Toll Free', base_price: '0.0700', current_price: '0.0700' },
    ],
    inbound_call_prices: [{ number_type: 'mobile', base_price: '0.0100', current_price: '0.0100' }],
    price_unit: 'USD',
  },
  '/v1/PhoneNumbers/Countries/US': {
    country: 'United States',
    iso_country: 'US',
    phone_number_prices: [
      { number_type: 'local', base_price: '1.15', current_price: '1.15' },
      { number_type: 'toll free', base_price: '2.15', current_price: '2.15' },
    ],
    price_unit: 'USD',
  },
  '/v1/PhoneNumbers/Countries/GB': {
    country: 'United Kingdom',
    iso_country: 'GB',
    phone_number_prices: [
      { number_type: 'local', base_price: '3.50', current_price: '3.50' },
      { number_type: 'mobile', base_price: '2.50', current_price: '2.50' },
      { number_type: 'national', base_price: null, current_price: null },
    ],
    price_unit: 'USD',
  },
};

function fake(overrides: Record<string, Record<string, unknown>> = {}, asked: string[] = []) {
  const basic = (sid: string) => `Basic ${Buffer.from(`${sid}:secret`).toString('base64')}`;
  const transport = (request: HttpRequest): Promise<HttpAnswer> => {
    const url = new URL(request.url);
    const parent = [PARENT, SECOND].find((p) => request.headers['authorization'] === basic(p)) ?? 'unknown';
    asked.push(`${parent.slice(-1)} ${url.host} ${url.pathname}`);
    const answer = overrides[parent]?.[url.pathname] ?? ANSWERS[url.pathname];
    if (typeof answer === 'number') return Promise.resolve({ status: answer, headers: {}, body: Buffer.from(JSON.stringify({ code: 20500, message: 'down' })) });
    if (answer === undefined) return Promise.resolve({ status: 404, headers: {}, body: Buffer.from(JSON.stringify({ code: 20404, message: 'not found' })) });
    return Promise.resolve({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(answer)) });
  };
  return createClient({
    credentials: { accountSid: PARENT, username: PARENT, password: 'secret' },
    parents: [{ accountSid: SECOND, username: SECOND, password: 'secret' }],
    transport,
  });
}

const COUNTRIES = { messaging: ['US', 'CA', 'GB', 'JP'], voice: ['US', 'DE'], numbers: ['US', 'GB'] };
const NOW = () => Date.parse('2026-11-29T12:00:00Z');
const PRICING: SupplierPricing = { marginBps: { usage: 3_000, fees: 0 }, freshForMs: 7 * 86_400_000, everyMs: 6 * 3_600_000 };

const cost = (read: RatesRead): Record<string, bigint> => Object.fromEntries(read.rates.map((r) => [r.item, r.cost]));
const rate = (read: RatesRead, item: string): ImportedRate => {
  const r = read.rates.find((x) => x.item === item);
  if (r === undefined) throw new Error(`${item} was not priced`);
  return r;
};

describe("Twilio's rates for the supplier import", () => {
  it('prices US texts, from a local or a toll-free number alike, as the dearest network’s base plus its own carrier fees, and an MMS from the table’s base', async () => {
    const asked: string[] = [];
    const read = await twilioRates(fake({}, asked), { now: NOW, countries: COUNTRIES }).read();
    const c = cost(read);
    expect(c['sms.out']).toBe(13_300n);
    expect(c['sms.in']).toBe(11_800n);
    expect([c['mms.out'], c['mms.in']]).toEqual([32_000n, 30_000n]);
    expect(read.rates.filter((r) => r.item.endsWith('.tollfree'))).toEqual([]);
    expect(rate(read, 'sms.out').parts.map((p) => [p.amount, p.source])).toEqual([
      [8_300n, 'https://pricing.twilio.com/v1/Messaging/Countries/US'],
      [5_000n, 'https://www.twilio.com/en-us/sms/pricing/us'],
    ]);
    expect(rate(read, 'sms.out').label).toBe('A text segment sent to United States');
    expect(asked).toContain('1 pricing.twilio.com /v1/Messaging/Countries/US');
    expect(asked).toContain('2 pricing.twilio.com /v1/Messaging/Countries/US');
  });

  it('prices Canada apart from the US (Bell’s fees are dearer), a country whose page lists no fees at its API price, and leaves a country the table does not know unpriced', async () => {
    const read = await twilioRates(fake(), { now: NOW, countries: COUNTRIES }).read();
    const c = cost(read);
    expect(c['sms.out.ca']).toBe(17_000n);
    expect(c['mms.out.ca']).toBe(54_300n);
    expect(c['sms.out.gb']).toBe(56_000n);
    expect(c['sms.in.gb']).toBe(7_500n);
    expect(c['sms.out.jp']).toBeUndefined();
    expect(read.unpriced).toContainEqual({ item: 'sms.out.jp', why: 'the fee table does not know the carrier fees of texts to JP' });
    expect(read.complete).toEqual(expect.arrayContaining(['messaging:US', 'messaging:CA', 'messaging:GB', 'messaging:JP', 'voice:US', 'voice:DE', 'numbers:US', 'numbers:GB', 'fees']));
  });

  it('prices each call destination group on its own, the phone leg alone: the US standard rate and Alaska apart, and routes by the caller’s prefixes beside one for any caller; the app or SIP leg and a conference are fees of their own', async () => {
    const read = await twilioRates(fake(), { now: NOW, countries: COUNTRIES }).read();
    const c = cost(read);
    expect(c['voice.out']).toBe(14_000n);
    expect(c['voice.out.us.alaska']).toBe(94_500n);
    expect(c['voice.out.us.hawaii']).toBe(14_000n);
    expect(rate(read, 'voice.out.us.alaska').route).toEqual({ service: 'voice.out', destinationPrefixes: ['1907'], originationPrefixes: ['ALL'] });
    expect(c['voice.in']).toBe(8_500n);
    expect(c['voice.tollfree.in']).toBe(22_000n);
    expect([c['voice.app'], c['voice.conference.us1'], c['voice.conference.ie1'], c['voice.conference']]).toEqual([4_000n, 1_800n, 2_500n, 4_000n]);
    expect(c['voice.amd']).toBe(7_500n);
    expect(c['voice.out.de']).toBe(30_000n);
    expect(c['voice.out.de.mobile']).toBe(200_000n);
    expect(c['voice.out.de.mobile.o49']).toBe(80_000n);
    expect(rate(read, 'voice.out.de.mobile.o49').route).toEqual({ service: 'voice.out', destinationPrefixes: ['4915', '4916', '4917'], originationPrefixes: ['49'] });
    expect(c['voice.out.de.toll-free']).toBe(30_000n);
    expect(c['voice.out.de.toll-free.o49']).toBe(50_000n);
    expect(c['voice.out.de.toll-free.o33']).toBe(70_000n);
    expect(c['voice.in.de.mobile']).toBe(10_000n);
  });

  it('prices a number’s month by its country and type, and the fee table’s own fees', async () => {
    const read = await twilioRates(fake(), { now: NOW, countries: COUNTRIES }).read();
    const c = cost(read);
    expect([c['number.local.month'], c['number.toll-free.month'], c['number.local.month.gb'], c['number.mobile.month.gb']]).toEqual([1_150_000n, 2_150_000n, 3_500_000n, 2_500_000n]);
    expect(read.unpriced).toContainEqual({ item: 'number.national.month.gb', why: 'Twilio gives no price for national numbers in GB' });
    expect(c['a2p.brand.standard']).toBe(46_000_000n);
    expect(rate(read, 'a2p.brand.standard').margin).toBe('fees');
    expect(c['a2p.campaign.month.standard']).toBe(10_000_000n);
    expect(c['lookup']).toBe(8_000n);
  });

  it('prices a route at the dearest parent, and leaves out a scope a parent could not answer', async () => {
    const dearer = { ...(ANSWERS['/v1/Messaging/Countries/US'] as object), outbound_sms_prices: carriers(['Verizon Wireless'], '0.0095') };
    const read = await twilioRates(fake({ [SECOND]: { '/v1/Messaging/Countries/US': dearer, '/v2/Voice/Countries/DE': 503 } }), { now: NOW, countries: COUNTRIES }).read();
    const c = cost(read);
    expect(c['sms.out']).toBe(14_500n);
    expect(c['voice.out.de']).toBeUndefined();
    expect(read.complete).not.toContain('voice:DE');
    expect(read.failed).toEqual([{ scope: 'voice:DE', why: 'down' }]);
  });

  it('is published at its usage margin over cost on usage and A2P fees at Twilio’s own fee: the published US rates', async () => {
    const read = await twilioRates(fake(), { now: NOW, countries: COUNTRIES }).read();
    const staged = stage(read, PRICING);
    if ('refused' in staged) throw new Error(staged.refused);
    const price = Object.fromEntries(staged.rates.map((r) => [r.item, r.price]));
    expect({
      text: price['sms.out'],
      textIn: price['sms.in'],
      mms: price['mms.out'],
      minute: price['voice.out'],
      alaska: price['voice.out.us.alaska'],
      minuteIn: price['voice.in'],
      local: price['number.local.month'],
      tollFree: price['number.toll-free.month'],
      brand: price['a2p.brand.standard'],
      campaignMonth: price['a2p.campaign.month.standard'],
    }).toEqual({
      text: 17_290n,
      textIn: 15_340n,
      mms: 41_600n,
      minute: 18_200n,
      alaska: 122_850n,
      minuteIn: 11_050n,
      local: 1_495_000n,
      tollFree: 2_795_000n,
      brand: 46_000_000n,
      campaignMonth: 10_000_000n,
    });
  });
});
