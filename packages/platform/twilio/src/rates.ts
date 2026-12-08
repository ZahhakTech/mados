// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { priceMicros } from './billing.ts';
import { TwilioError, type TwilioClient } from './client.ts';
import { FEE_SOURCES, FEE_TABLE, NO_TEXT_FEE_COUNTRIES, REVIEWED, feesOn, type CarrierFee, type Direction, type FeeEntry, type MmsBase, type Sender } from './fees.ts';
import { convertedWords, ecbRates, noRate, usdMicros, usdText, type Exchange, type ExchangeRates } from './fx.ts';

export interface ImportedRate {
  item: string;
  cost: bigint;
  per?: number;
  margin: 'usage' | 'fees';
  unit: string;
  currency: string;
  label: string;
  scope: string;
  route?: { service: string; destinationPrefixes: string[]; originationPrefixes: string[] };
  parts: { amount: bigint; what: string; source: string; at: string }[];
}

export interface RatesRead {
  provider: string;
  readAt: Date;
  rates: ImportedRate[];
  complete: string[];
  unpriced: { item: string; why: string }[];
  failed: { scope: string; why: string }[];
}

export interface RateCountries {
  messaging: readonly string[];
  voice: readonly string[] | 'all';
  numbers: readonly string[];
}

export const RATE_COUNTRIES: RateCountries = {
  messaging: ['US', 'CA', ...NO_TEXT_FEE_COUNTRIES],
  voice: 'all',
  numbers: ['AR', 'AT', 'AU', 'BE', 'BR', 'CA', 'CH', 'CL', 'CN', 'CO', 'CZ', 'DE', 'DK', 'ES', 'FI', 'FR', 'GB', 'ID', 'IE', 'IL', 'IT', 'JP', 'MX', 'MY', 'NL', 'NO', 'NZ', 'PE', 'PH', 'PL', 'PT', 'RO', 'TH', 'US', 'ZA'],
};

type Price = { number_type?: unknown; base_price?: unknown; current_price?: unknown };
export interface MessagingCountry {
  country?: unknown;
  iso_country?: unknown;
  outbound_sms_prices?: { carrier?: unknown; mcc?: unknown; mnc?: unknown; prices?: Price[] }[] | null;
  inbound_sms_prices?: Price[] | null;
  price_unit?: unknown;
}
export interface VoiceCountry {
  country?: unknown;
  iso_country?: unknown;
  outbound_prefix_prices?: { origination_prefixes?: unknown; destination_prefixes?: unknown; friendly_name?: unknown; base_price?: unknown; current_price?: unknown }[] | null;
  inbound_call_prices?: Price[] | null;
  price_unit?: unknown;
}
export interface NumbersCountry {
  country?: unknown;
  iso_country?: unknown;
  phone_number_prices?: Price[] | null;
  price_unit?: unknown;
}

function micros(value: unknown): bigint | null {
  if (typeof value === 'number' && Number.isFinite(value)) return priceMicros(value.toFixed(6));
  if (typeof value === 'string' && value.trim() !== '') return priceMicros(value);
  return null;
}

const current = (p: { base_price?: unknown; current_price?: unknown }): bigint | null => micros(p.current_price) ?? micros(p.base_price);

const isUsd = (unit: unknown): boolean => unit === undefined || unit === null || (typeof unit === 'string' && unit.toUpperCase() === 'USD');

function senderOf(numberType: unknown): Sender | null {
  const t = typeof numberType === 'string' ? numberType.toLowerCase().replace(/[\s_-]+/g, '') : '';
  if (t === 'local' || t === 'mobile' || t === 'national') return 'local';
  if (t === 'tollfree') return 'tollfree';
  return null;
}

function textItem(product: 'sms' | 'mms', direction: Direction, country: string, sender: Sender): string {
  return `${product}.${direction}${country === 'US' ? '' : `.${country.toLowerCase()}`}${sender === 'tollfree' ? '.tollfree' : ''}`;
}

type Partial = { rates: ImportedRate[]; unpriced: { item: string; why: string }[] };

const apiSource = (path: string): string => `https://pricing.twilio.com${path}`;

const feeFor = (entries: readonly CarrierFee[], carrier: string): CarrierFee | null =>
  entries.find((e) => e.network !== 'other' && e.network.match.test(carrier)) ?? entries.find((e) => e.network === 'other') ?? null;

export function messagingRates(country: string, answer: MessagingCountry, fees: readonly FeeEntry[], readAt: string): Partial {
  const out: Partial = { rates: [], unpriced: [] };
  const scope = `messaging:${country}`;
  const path = `/v1/Messaging/Countries/${country}`;
  const name = typeof answer.country === 'string' ? answer.country : country;
  if (!isUsd(answer.price_unit)) {
    out.unpriced.push({ item: `sms.out${country === 'US' ? '' : `.${country.toLowerCase()}`}`, why: `Twilio priced texts to ${country} in ${String(answer.price_unit)}, not USD, and ${noRate(String(answer.price_unit))}` });
    return out;
  }
  const carrierFees = fees.filter((f): f is CarrierFee => f.kind === 'carrier-fee' && f.country === country);
  const noFees = fees.some((f) => f.kind === 'no-text-fees' && f.country === country);
  const mmsBase = (sender: Sender, direction: Direction): MmsBase | undefined => fees.find((f): f is MmsBase => f.kind === 'mms-base' && f.country === country && f.sender === sender && f.direction === direction);
  const networks = new Map<Sender, { carrier: string; base: bigint }[]>();
  for (const n of answer.outbound_sms_prices ?? []) {
    const carrier = typeof n.carrier === 'string' && n.carrier !== '' ? n.carrier : 'Unknown network';
    for (const p of n.prices ?? []) {
      const sender = senderOf(p.number_type);
      const base = current(p);
      if (sender === null || base === null) continue;
      const list = networks.get(sender) ?? [];
      const had = list.find((x) => x.carrier === carrier);
      if (had) had.base = had.base > base ? had.base : base;
      else list.push({ carrier, base });
      networks.set(sender, list);
    }
  }
  const inbound = new Map<Sender, bigint>();
  for (const p of answer.inbound_sms_prices ?? []) {
    const sender = senderOf(p.number_type);
    const price = current(p);
    if (sender === null || price === null) continue;
    inbound.set(sender, (inbound.get(sender) ?? 0n) > price ? (inbound.get(sender) ?? 0n) : price);
  }
  const at = readAt;
  const push = (item: string, unit: string, label: string, parts: ImportedRate['parts']) => {
    out.rates.push({ item, cost: parts.reduce((t, p) => t + p.amount, 0n), margin: 'usage', unit, currency: 'USD', label, scope, parts });
  };
  const senders: Sender[] = ['local', 'tollfree'];
  if (carrierFees.length === 0 && !noFees) {
    for (const sender of senders) {
      if (networks.has(sender)) out.unpriced.push({ item: textItem('sms', 'out', country, sender), why: `the fee table does not know the carrier fees of texts to ${country}` });
      if (inbound.has(sender)) out.unpriced.push({ item: textItem('sms', 'in', country, sender), why: `the fee table does not know the carrier fees of texts in ${country}` });
    }
    return out;
  }
  if (noFees) {
    const all = [...(networks.get('local') ?? []), ...(networks.get('tollfree') ?? [])];
    const top = all.reduce<{ carrier: string; base: bigint } | null>((m, x) => (m === null || x.base > m.base ? x : m), null);
    if (top !== null) push(textItem('sms', 'out', country, 'local'), 'segment', `A text segment sent to ${name}`, [{ amount: top.base, what: `Twilio's price to ${top.carrier}, the dearest network there (no carrier fees listed)`, source: apiSource(path), at }]);
    const inTop = [...inbound.values()].reduce<bigint | null>((m, x) => (m === null || x > m ? x : m), null);
    if (inTop !== null) push(textItem('sms', 'in', country, 'local'), 'segment', `A text segment received on a number in ${name}`, [{ amount: inTop, what: "Twilio's inbound price (no carrier fees listed)", source: apiSource(path), at }]);
    return out;
  }
  const fromWord = (sender: Sender) => (sender === 'tollfree' ? 'toll-free' : 'local');
  for (const product of ['sms', 'mms'] as const) {
    const noun = product === 'sms' ? 'A text segment' : 'An MMS';
    const unit = product === 'sms' ? 'segment' : 'message';
    const outItem = textItem(product, 'out', country, 'local');
    let best: { parts: ImportedRate['parts']; sum: bigint } | null = null;
    let why: string | null = null;
    let any = false;
    for (const sender of senders) {
      const list = networks.get(sender) ?? [];
      const base = product === 'mms' ? mmsBase(sender, 'out') : undefined;
      if (list.length === 0 || (product === 'mms' && base === undefined)) continue;
      any = true;
      const feesOut = carrierFees.filter((f) => f.product === product && f.sender === sender && f.direction === 'out');
      for (const n of list) {
        const fee = feeFor(feesOut, n.carrier);
        if (fee === null) {
          why = `the fee table has no carrier fee for ${n.carrier} in ${country}`;
          break;
        }
        const baseAmount = base === undefined ? n.base : BigInt(base.amount);
        const sum = baseAmount + BigInt(fee.amount);
        if (best === null || sum > best.sum) {
          best = {
            sum,
            parts: [
              base === undefined
                ? { amount: n.base, what: `Twilio's base price to ${n.carrier} from a ${fromWord(sender)} number`, source: apiSource(path), at }
                : { amount: BigInt(base.amount), what: `Twilio's MMS price from a ${fromWord(sender)} number`, source: FEE_SOURCES[base.source], at: REVIEWED },
              { amount: BigInt(fee.amount), what: `${fee.network === 'other' ? 'Other carriers’' : `${fee.network.name}’s`} carrier fee (${n.carrier})`, source: FEE_SOURCES[fee.source], at: REVIEWED },
            ],
          };
        }
      }
      if (why !== null) break;
    }
    if (!any) why = product === 'mms' ? `the fee table has no MMS price in ${country}` : `Twilio lists no network for texts to ${country}`;
    if (why !== null) out.unpriced.push({ item: outItem, why });
    else if (best !== null) push(outItem, unit, `${noun} sent to ${name}`, best.parts);
    const inItem = textItem(product, 'in', country, 'local');
    let top: { parts: ImportedRate['parts']; sum: bigint } | null = null;
    for (const sender of senders) {
      const mms = mmsBase(sender, 'in');
      const inBase = product === 'mms' ? (mms === undefined ? null : BigInt(mms.amount)) : (inbound.get(sender) ?? null);
      const feesIn = carrierFees.filter((f) => f.product === product && f.sender === sender && f.direction === 'in');
      if (inBase === null || feesIn.length === 0) continue;
      const fee = feesIn.reduce((m, f) => (f.amount > m.amount ? f : m));
      const sum = inBase + BigInt(fee.amount);
      if (top === null || sum > top.sum) {
        top = {
          sum,
          parts: [
            product === 'sms'
              ? { amount: inBase, what: `Twilio's inbound price on a ${fromWord(sender)} number`, source: apiSource(path), at }
              : { amount: inBase, what: `Twilio's inbound MMS price on a ${fromWord(sender)} number`, source: FEE_SOURCES[mms?.source ?? 'smsUs'], at: REVIEWED },
            { amount: BigInt(fee.amount), what: `the dearest inbound carrier fee (${fee.network === 'other' ? 'other carriers' : fee.network.name})`, source: FEE_SOURCES[fee.source], at: REVIEWED },
          ],
        };
      }
    }
    if (top === null) out.unpriced.push({ item: inItem, why: `no price for ${product === 'sms' ? 'texts' : 'MMS'} received on a number in ${country}` });
    else push(inItem, unit, `${noun} received on a ${name} number`, top.parts);
  }
  return out;
}

const slug = (words: string): string =>
  words
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const prefixesOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()) : []);

export function voiceRates(country: string, answer: VoiceCountry, _fees: readonly FeeEntry[], readAt: string): Partial {
  const out: Partial = { rates: [], unpriced: [] };
  const scope = `voice:${country}`;
  const path = `/v2/Voice/Countries/${country}`;
  const name = typeof answer.country === 'string' && answer.country !== '' ? answer.country : country;
  const cc = country.toLowerCase();
  const base = country === 'US' ? 'voice.out' : `voice.out.${cc}`;
  if (!isUsd(answer.price_unit)) {
    out.unpriced.push({ item: base, why: `Twilio priced calls to ${country} in ${String(answer.price_unit)}, not USD, and ${noRate(String(answer.price_unit))}` });
    return out;
  }
  type Group = { words: string; dest: string[]; orig: string[]; price: bigint };
  const groups: Group[] = [];
  for (const g of answer.outbound_prefix_prices ?? []) {
    const price = current(g);
    const dest = prefixesOf(g.destination_prefixes).sort();
    const origRaw = prefixesOf(g.origination_prefixes).map((p) => p.toUpperCase()).sort();
    const orig = origRaw.length === 0 || origRaw.some((p) => p === 'ALL' || p === 'ROW') ? ['ALL'] : origRaw;
    const words = (typeof g.friendly_name === 'string' ? g.friendly_name : '').replace(/\s*[-–:,]\s*from\s+[^-–:,]*$/i, '').trim();
    if (price === null || dest.length === 0 || !dest.every((p) => /^\d{1,15}$/.test(p)) || !orig.every((p) => p === 'ALL' || /^\d{1,15}$/.test(p))) continue;
    groups.push({ words, dest, orig, price });
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const restOf = (g: Group): string | null => {
    const m = new RegExp(`^.*?\\b${escaped}\\b\\s*[-–:,]?\\s*`, 'i').exec(g.words);
    return m === null ? null : slug(g.words.slice(m[0].length));
  };
  const shortest = groups.reduce((n, g) => g.dest.reduce((m, p) => Math.min(m, p.length), n), 99);
  const named = groups.some((g) => restOf(g) === '');
  const isBase = (g: Group) => (named ? restOf(g) === '' : g.dest.some((p) => p.length === shortest));
  const byDest = new Map<string, Group[]>();
  for (const g of groups) {
    const key = g.dest.join(',');
    byDest.set(key, [...(byDest.get(key) ?? []), g]);
  }
  const dearest = (of: readonly Group[]): Group | undefined => of.reduce<Group | undefined>((m, g) => (m === undefined || g.price > m.price || (g.price === m.price && g.words < m.words) ? g : m), undefined);
  const lists = [...byDest.entries()]
    .map(([key, list]) => ({ key, list, any: dearest(list.filter((g) => g.orig[0] === 'ALL')) }))
    .map((x) => ({ ...x, named: x.any ?? dearest(x.list) }))
    .sort((a, b) => ((a.named?.words ?? '') < (b.named?.words ?? '') ? -1 : (a.named?.words ?? '') > (b.named?.words ?? '') ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const used = new Set<string>();
  const itemOf = (g: Group): string => {
    const words = isBase(g) ? '' : (restOf(g) || slug(g.words) || `p${g.dest[0] ?? ''}`);
    let item = words === '' ? base : `${country === 'US' ? 'voice.out.us' : base}.${words}`;
    item = item.slice(0, 56).replace(/[.-]+$/, '');
    let n = 2;
    const stem = item;
    while (used.has(item)) item = `${stem}-${n++}`;
    used.add(item);
    return item;
  };
  const anyAt = new Map<string, Group>();
  for (const g of groups) {
    if (g.orig[0] !== 'ALL') continue;
    for (const p of g.dest) {
      const had = anyAt.get(p);
      if (had === undefined || g.price > had.price) anyAt.set(p, g);
    }
  }
  const coverOf = (p: string): Group | null => {
    for (let n = p.length; n > 0; n--) {
      const g = anyAt.get(p.slice(0, n));
      if (g !== undefined) return g;
    }
    return null;
  };
  const label = (g: Group, callers: string) => `A call minute to ${g.words === '' ? name : g.words}${callers}`;
  const unique = (stem: string): string => {
    let o = stem.slice(0, 60);
    for (let n = 2; used.has(o); n++) o = `${stem.slice(0, 56)}-${n}`;
    used.add(o);
    return o;
  };
  for (const { list, any, named } of lists) {
    if (named === undefined) continue;
    const item = itemOf(named);
    const anyRoutes: { prefixes: string[]; top: Group; covered: boolean }[] = [];
    if (any !== undefined) anyRoutes.push({ prefixes: named.dest, top: any, covered: true });
    else {
      const byCover = new Map<Group | null, string[]>();
      for (const p of named.dest) {
        if (anyAt.has(p)) continue;
        const cover = coverOf(p);
        byCover.set(cover, [...(byCover.get(cover) ?? []), p]);
      }
      for (const [cover, prefixes] of byCover) anyRoutes.push({ prefixes, top: cover ?? dearest(list) ?? named, covered: cover !== null });
    }
    for (const [k, r] of anyRoutes.entries()) {
      out.rates.push({
        item: k === 0 ? item : unique(`${item}-any${k + 1}`),
        cost: r.top.price,
        margin: 'usage',
        unit: 'minute',
        currency: 'USD',
        label: label(r.covered ? r.top : named, r.covered ? '' : ' (from any number: the most of its caller routes)'),
        scope,
        route: { service: 'voice.out', destinationPrefixes: r.prefixes, originationPrefixes: ['ALL'] },
        parts: [{ amount: r.top.price, what: `Twilio's price to ${r.top.words === '' ? name : r.top.words}${r.covered ? '' : ' for the dearest of its caller routes'}`, source: apiSource(path), at: readAt }],
      });
    }
    const callers = list.filter((g) => g.orig[0] !== 'ALL').sort((a, b) => (a.orig.join(',') < b.orig.join(',') ? -1 : a.orig.join(',') > b.orig.join(',') ? 1 : a.price > b.price ? -1 : a.price < b.price ? 1 : 0));
    for (const g of callers) {
      const o = unique(`${item}.o${g.orig[0] ?? ''}`);
      out.rates.push({
        item: o,
        cost: g.price,
        margin: 'usage',
        unit: 'minute',
        currency: 'USD',
        label: label(g, ` from a number starting +${g.orig.slice(0, 3).join(', +')}${g.orig.length > 3 ? '…' : ''}`),
        scope,
        route: { service: 'voice.out', destinationPrefixes: g.dest, originationPrefixes: g.orig },
        parts: [{ amount: g.price, what: `Twilio's price to ${g.words === '' ? name : g.words} from those numbers`, source: apiSource(path), at: readAt }],
      });
    }
  }
  if (groups.length === 0) out.unpriced.push({ item: base, why: `Twilio lists no price for calls to ${country}` });
  for (const p of answer.inbound_call_prices ?? []) {
    const price = current(p);
    const type = typeof p.number_type === 'string' ? slug(p.number_type).replace(/-/g, '') : '';
    if (price === null || type === '') continue;
    const item = country === 'US' && type === 'local' ? 'voice.in' : country === 'US' && type === 'tollfree' ? 'voice.tollfree.in' : `voice.in.${cc}.${type}`;
    out.rates.push({
      item,
      cost: price,
      margin: 'usage',
      unit: 'minute',
      currency: 'USD',
      label: `A call minute in on a ${name} ${type === 'tollfree' ? 'toll-free' : type} number`,
      scope,
      parts: [{ amount: price, what: `Twilio's inbound price on a ${type === 'tollfree' ? 'toll-free' : type} number`, source: apiSource(path), at: readAt }],
    });
  }
  return out;
}

export function numberRates(country: string, answer: NumbersCountry, readAt: string): Partial {
  const out: Partial = { rates: [], unpriced: [] };
  const path = `/v1/PhoneNumbers/Countries/${country}`;
  const name = typeof answer.country === 'string' && answer.country !== '' ? answer.country : country;
  if (!isUsd(answer.price_unit)) {
    out.unpriced.push({ item: `number.local.month.${country.toLowerCase()}`, why: `Twilio priced numbers in ${country} in ${String(answer.price_unit)}, not USD, and ${noRate(String(answer.price_unit))}` });
    return out;
  }
  for (const p of answer.phone_number_prices ?? []) {
    const price = current(p);
    const t = typeof p.number_type === 'string' ? p.number_type.toLowerCase().replace(/[\s_]+/g, '-') : '';
    const type = t === 'tollfree' ? 'toll-free' : t;
    if (!['local', 'mobile', 'national', 'toll-free'].includes(type)) continue;
    const item = country === 'US' ? `number.${type}.month` : `number.${type}.month.${country.toLowerCase()}`;
    if (price === null || price <= 0n) {
      out.unpriced.push({ item, why: `Twilio gives no price for ${type} numbers in ${country}` });
      continue;
    }
    out.rates.push({ item, cost: price, margin: 'usage', unit: 'month', currency: 'USD', label: `A month of a ${name} ${type} number`, scope: `numbers:${country}`, parts: [{ amount: price, what: `Twilio's price a month`, source: apiSource(path), at: readAt }] });
  }
  return out;
}

export function ownFeeRates(fees: readonly FeeEntry[]): ImportedRate[] {
  return fees.flatMap((f) =>
    f.kind === 'fee'
      ? [{ item: f.item, cost: BigInt(f.amount), margin: f.margin, unit: f.unit, currency: 'USD', label: f.label, scope: 'fees', parts: [{ amount: BigInt(f.amount), what: f.label, source: FEE_SOURCES[f.source], at: REVIEWED }] }]
      : [],
  );
}

export function answerInUsd(answer: unknown, currency: string, rates: ExchangeRates): { answer: unknown; was: Map<bigint, string> } {
  if (usdMicros('1', currency, rates) === null) throw new Error(`Twilio priced it in ${currency}, not USD, and ${noRate(currency)} (the ECB's rates of ${rates.day} list none)`);
  const was = new Map<bigint, string>();
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      const text = key !== 'base_price' && key !== 'current_price' ? null : typeof v === 'number' && Number.isFinite(v) ? v.toFixed(6) : typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
      const usd = text === null ? null : usdMicros(text, currency, rates);
      if (text !== null && usd !== null) was.set(usd, text);
      out[key] = usd === null ? walk(v) : usdText(usd);
    }
    return out;
  };
  const converted = walk(answer);
  return { answer: converted !== null && typeof converted === 'object' ? { ...converted, price_unit: 'USD' } : converted, was };
}

function sayConverted(part: Partial, was: ReadonlyMap<bigint, string>, currency: string, rates: ExchangeRates): Partial {
  const api = apiSource('');
  return {
    unpriced: part.unpriced,
    rates: part.rates.map((r) => ({
      ...r,
      parts: r.parts.map((p) => {
        const wrote = p.source.startsWith(api) ? was.get(p.amount) : undefined;
        return wrote === undefined ? p : { ...p, what: `${p.what} (${convertedWords(wrote, currency, rates)})` };
      }),
    })),
  };
}

const NO_PAGE = Symbol('no page');
const noPage = (error: unknown): typeof NO_PAGE => {
  if (error instanceof TwilioError && error.status === 404) return NO_PAGE;
  throw error;
};

async function pooled<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      const item = items[i];
      if (item !== undefined) out[i] = await work(item);
    }
  });
  await Promise.all(runners);
  return out;
}

export function twilioRates(client: TwilioClient, o: { now?: () => number; countries?: RateCountries; fees?: readonly FeeEntry[]; concurrency?: number; exchange?: Exchange } = {}): { provider: 'twilio'; read(): Promise<RatesRead> } {
  const now = o.now ?? Date.now;
  const countries = o.countries ?? RATE_COUNTRIES;
  const exchange = o.exchange ?? ecbRates({ now });
  const ask = async <T>(parent: string, path: string): Promise<T> => (await client.call({ host: 'pricing', method: 'GET', path, parent })) as T;
  const why = (error: unknown) => (error instanceof Error ? error.message : String(error));

  async function voiceCountries(parent: string): Promise<string[]> {
    const out: string[] = [];
    let path: string | null = '/v2/Voice/Countries?PageSize=1000';
    for (let page = 0; path !== null && page < 20; page++) {
      const answer: { countries?: { iso_country?: unknown }[]; meta?: { next_page_url?: unknown } } | null = await ask(parent, path);
      for (const c of answer?.countries ?? []) if (typeof c.iso_country === 'string' && /^[A-Z]{2}$/.test(c.iso_country)) out.push(c.iso_country);
      const next: unknown = answer?.meta?.next_page_url;
      path = typeof next === 'string' && next !== '' ? new URL(next).pathname + new URL(next).search : null;
    }
    return out;
  }

  return {
    provider: 'twilio',
    async read() {
      const readAt = new Date(now());
      const at = readAt.toISOString();
      const fees = feesOn(at.slice(0, 10), o.fees ?? FEE_TABLE);
      const parents = client.parents;
      const rates: ImportedRate[] = [...ownFeeRates(fees)];
      const unpriced: { item: string; why: string }[] = [];
      const failed: { scope: string; why: string }[] = [];
      const complete: string[] = ['fees'];
      let voice: readonly string[] = [];
      if (countries.voice === 'all') {
        try {
          const lists = await Promise.all(parents.map((p) => voiceCountries(p)));
          voice = [...new Set(lists.flat())].sort();
        } catch (error) {
          failed.push({ scope: 'voice:*', why: `the list of countries could not be read: ${why(error)}` });
        }
      } else {
        voice = countries.voice;
      }
      const scopes: { scope: string; path: string; take: (answer: unknown) => Partial }[] = [
        ...countries.messaging.map((c) => ({ scope: `messaging:${c}`, path: `/v1/Messaging/Countries/${c}`, take: (a: unknown) => messagingRates(c, a as MessagingCountry, fees, at) })),
        ...voice.map((c) => ({ scope: `voice:${c}`, path: `/v2/Voice/Countries/${c}`, take: (a: unknown) => voiceRates(c, a as VoiceCountry, fees, at) })),
        ...countries.numbers.map((c) => ({ scope: `numbers:${c}`, path: `/v1/PhoneNumbers/Countries/${c}`, take: (a: unknown) => numberRates(c, a as NumbersCountry, at) })),
      ];
      let dayRates: Promise<ExchangeRates> | null = null;
      const inUsd = async (answer: unknown, take: (answer: unknown) => Partial): Promise<Partial> => {
        const unit = answer !== null && typeof answer === 'object' ? (answer as { price_unit?: unknown }).price_unit : undefined;
        if (isUsd(unit)) return take(answer);
        const currency = String(unit).toUpperCase();
        let day: ExchangeRates;
        try {
          day = await (dayRates ??= exchange());
        } catch (error) {
          throw new Error(`Twilio priced it in ${currency}, not USD, and ${noRate(currency, why(error))}`, { cause: error });
        }
        const converted = answerInUsd(answer, currency, day);
        return sayConverted(take(converted.answer), converted.was, currency, day);
      };
      const results = await pooled(scopes, o.concurrency ?? 8, async (s) => {
        try {
          const answers = await Promise.all(parents.map((p) => ask<unknown>(p, s.path).catch(noPage)));
          if (answers.every((a) => a === NO_PAGE)) return { s, part: { rates: [], unpriced: [{ item: s.scope, why: `Twilio prices nothing for it (its Pricing API has no ${s.path})` }] } };
          return { s, part: merge(await Promise.all(answers.map((a) => (a === NO_PAGE ? Promise.resolve({ rates: [], unpriced: [] }) : inUsd(a, s.take))))) };
        } catch (error) {
          return { s, error: why(error) };
        }
      });
      for (const r of results) {
        if ('error' in r) {
          failed.push({ scope: r.s.scope, why: r.error });
          continue;
        }
        complete.push(r.s.scope);
        for (const x of r.part.rates) {
          if (x.cost > 0n) rates.push(x);
          else unpriced.push({ item: x.item, why: `Twilio gives a price of nothing for it (${r.s.scope})` });
        }
        for (const x of r.part.unpriced) unpriced.push(x);
      }
      return { provider: 'twilio', readAt, rates, complete, unpriced: dedupe(unpriced), failed };
    },
  };
}

export function merge(parts: readonly Partial[]): Partial {
  const byItem = new Map<string, ImportedRate[]>();
  for (const p of parts) for (const r of p.rates) byItem.set(r.item, [...(byItem.get(r.item) ?? []), r]);
  const unpriced: { item: string; why: string }[] = [];
  for (const p of parts) for (const u of p.unpriced) unpriced.push(u);
  const left = new Set(unpriced.map((u) => u.item));
  const rates: ImportedRate[] = [];
  for (const [item, list] of byItem) {
    if (left.has(item)) continue;
    if (list.length < parts.length) {
      unpriced.push({ item, why: 'not priced under every parent account of ours' });
      continue;
    }
    rates.push(list.reduce((m, r) => (r.cost > m.cost ? r : m)));
  }
  return { rates, unpriced };
}

function dedupe(list: { item: string; why: string }[]): { item: string; why: string }[] {
  const seen = new Set<string>();
  return list.filter((x) => (seen.has(x.item) ? false : (seen.add(x.item), true)));
}
