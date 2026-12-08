// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PlanMargins } from '@mados/billing';
import { IMPORT_VERSIONS_FROM, type PriceLine, type SupplierPricing } from '@mados/wallet';

export type Book = { version: number; validFrom: Date; items: Record<string, PriceLine> };

export type PriceList = { book: Book; supplier: SupplierPricing; planMargins: Readonly<Record<string, PlanMargins>> };

const OUR_CLOUD: ReadonlySet<string> = new Set(['staging', 'production', 'preview']);

export const CLOUD_PRICE_LIST: string = fileURLToPath(new URL('../../../infra/pricing/price-list.json', import.meta.url));

const AT_COST: SupplierPricing = { marginBps: { usage: 0, fees: 0 }, freshForMs: 7 * 86_400_000, everyMs: 6 * 3_600_000 };

const at = (cost: bigint, provider: string, per?: number): PriceLine => ({ ...(per === undefined ? {} : { per }), price: cost, cost, provider });

const costs: Record<string, PriceLine> = {
  'a2p.brand.standard': at(46_000_000n, 'twilio'),
  'a2p.brand.low-volume': at(4_500_000n, 'twilio'),
  'a2p.brand.sole-proprietor': at(4_500_000n, 'twilio'),
  'a2p.brand.vetting': at(41_500_000n, 'twilio'),
  'a2p.brand.appeal': at(11_000_000n, 'twilio'),
  'a2p.brand.authentication-retry': at(12_500_000n, 'twilio'),
  'a2p.campaign': at(15_000_000n, 'twilio'),
  'a2p.campaign.month.standard': at(10_000_000n, 'twilio'),
  'a2p.campaign.month.low-volume': at(1_500_000n, 'twilio'),
  'a2p.campaign.month.sole-proprietor': at(2_000_000n, 'twilio'),
  'a2p.campaign.month.charity': at(3_000_000n, 'twilio'),
  'a2p.campaign.month.emergency': at(5_000_000n, 'twilio'),
  'a2p.campaign.month.agents-franchises': at(30_000_000n, 'twilio'),
  'number.local.month': at(1_150_000n, 'twilio'),
  'number.mobile.month': at(1_150_000n, 'twilio'),
  'number.toll-free.month': at(2_150_000n, 'twilio'),
  lookup: at(8_000n, 'twilio'),
  'email.validation': at(2_500n, 'ses'),
  'sms.out': at(8_300n, 'twilio'),
  'sms.in': at(8_300n, 'twilio'),
  'mms.out': at(22_000n, 'twilio'),
  'mms.in': at(20_000n, 'twilio'),
  'voice.out': at(14_000n, 'twilio'),
  'voice.in': at(8_500n, 'twilio'),
  'voice.tollfree.in': at(22_000n, 'twilio'),
  'voice.app': at(4_000n, 'twilio'),
  'voice.sip': at(0n, 'livekit'),
  'sms.failed': at(1_000n, 'twilio'),
  'voice.conference': at(4_000n, 'twilio'),
  'voice.conference.us1': at(1_800n, 'twilio'),
  'voice.conference.us2': at(1_800n, 'twilio'),
  'voice.conference.ie1': at(2_500n, 'twilio'),
  'voice.conference.de1': at(2_500n, 'twilio'),
  'voice.conference.jp1': at(3_000n, 'twilio'),
  'voice.conference.sg1': at(3_000n, 'twilio'),
  'voice.conference.au1': at(3_000n, 'twilio'),
  'voice.conference.br1': at(4_000n, 'twilio'),
  'voice.drop': at(13_000n, 'twilio'),
  'voice.amd': at(7_500n, 'twilio'),
  'voice.transcript': at(10_000n, 'vertex'),
  'voice.transcript.live': at(27_000n, 'twilio'),
  'ai.in': at(750n, 'vertex', 1_000),
  'ai.out': at(3_750n, 'vertex', 1_000),
  'ai.pro.in': at(4_000n, 'vertex', 1_000),
  'ai.pro.out': at(20_000n, 'vertex', 1_000),
  'ai.image': at(20_000n, 'vertex'),
  'ai.search': at(5_000n, 'search'),
  'ai.video': at(150_000n, 'vertex'),
  'ai.computer': at(10_000n, 'browser'),
  'ai.voice': at(35_000n, 'vertex'),
  'code.run': at(0n, 'code-runtime', 1_000),
  'email.out': at(100n, 'ses'),
};

const DEFAULT_VERSION = IMPORT_VERSIONS_FROM - 1;

export const PROVIDER_COSTS: PriceList = { book: { version: DEFAULT_VERSION, validFrom: new Date('2000-01-01T00:00:00Z'), items: costs }, supplier: AT_COST, planMargins: {} };

const ITEM = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const MICROS = /^\d{1,15}$/;
const PLAN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MOST_PER = 2_147_483_647;
const LONGEST_MS = 3_650 * 86_400_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const whole = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const only = (o: Record<string, unknown>, keys: readonly string[], at: string, faults: string[]) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) faults.push(`${at}${k}: not a field`);
};

export function parsePriceList(json: unknown): PriceList | { faults: string[] } {
  const faults: string[] = [];
  if (!isObject(json)) return { faults: ['not an object'] };
  only(json, ['about', 'book', 'supplier', 'planMargins'], '', faults);
  const book = json['book'];
  const items: Record<string, PriceLine> = {};
  let version = 0;
  let validFrom = new Date(NaN);
  if (!isObject(book)) faults.push('book: not an object');
  else {
    only(book, ['version', 'validFrom', 'items'], 'book.', faults);
    if (whole(book['version'], 1, DEFAULT_VERSION - 1)) version = book['version'];
    else faults.push(`book.version: not a whole number from 1 to ${DEFAULT_VERSION - 1} (the default book's is ${DEFAULT_VERSION}, the import's start at ${IMPORT_VERSIONS_FROM})`);
    const from = book['validFrom'];
    const parts = typeof from === 'string' ? /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.exec(from) : null;
    if (parts !== null && Number(parts[3]) >= 1 && Number(parts[3]) <= new Date(Date.UTC(Number(parts[1]), Number(parts[2]), 0)).getUTCDate()) validFrom = new Date(from as string);
    if (Number.isNaN(validFrom.getTime())) faults.push('book.validFrom: not a date and time with its offset');
    const lines = book['items'];
    if (!isObject(lines) || Object.keys(lines).length === 0) faults.push('book.items: prices nothing');
    else
      for (const [item, line] of Object.entries(lines)) {
        const at = `book.items.${item}.`;
        if (!ITEM.test(item)) faults.push(`book.items.${item}: not an item name`);
        if (!isObject(line)) {
          faults.push(`${at.slice(0, -1)}: not an object`);
          continue;
        }
        only(line, ['per', 'price', 'cost', 'provider'], at, faults);
        const { per, price, cost, provider } = line;
        if (per !== undefined && !whole(per, 1, MOST_PER)) faults.push(`${at}per: not a whole number from 1 to ${MOST_PER}`);
        if (typeof price !== 'string' || !MICROS.test(price)) faults.push(`${at}price: not a whole number of millionths, as a string`);
        if (typeof cost !== 'string' || !MICROS.test(cost)) faults.push(`${at}cost: not a whole number of millionths, as a string`);
        if (typeof provider !== 'string' || !PROVIDER.test(provider)) faults.push(`${at}provider: not a provider's name`);
        if (ITEM.test(item) && typeof price === 'string' && typeof cost === 'string' && typeof provider === 'string' && MICROS.test(price) && MICROS.test(cost))
          items[item] = { ...(typeof per === 'number' ? { per } : {}), price: BigInt(price), cost: BigInt(cost), provider };
      }
  }
  const supplier = json['supplier'];
  let pricing: SupplierPricing = AT_COST;
  if (!isObject(supplier)) faults.push('supplier: not an object');
  else {
    only(supplier, ['marginBps', 'freshForMs', 'everyMs'], 'supplier.', faults);
    const m = supplier['marginBps'];
    if (!isObject(m) || !whole(m['usage'], 0, 100_000) || !whole(m['fees'], 0, 100_000)) faults.push('supplier.marginBps: not { usage, fees } in basis points from 0');
    else only(m, ['usage', 'fees'], 'supplier.marginBps.', faults);
    if (!whole(supplier['freshForMs'], 60_000, LONGEST_MS)) faults.push('supplier.freshForMs: not a whole number of milliseconds from a minute to ten years');
    if (!whole(supplier['everyMs'], 60_000, LONGEST_MS)) faults.push('supplier.everyMs: not a whole number of milliseconds from a minute to ten years');
    if (isObject(m)) pricing = { marginBps: { usage: m['usage'] as number, fees: m['fees'] as number }, freshForMs: supplier['freshForMs'] as number, everyMs: supplier['everyMs'] as number };
  }
  const plans = json['planMargins'];
  const planMargins: Record<string, PlanMargins> = Object.create(null) as Record<string, PlanMargins>;
  if (!isObject(plans)) faults.push('planMargins: not an object (give {} for none)');
  else
    for (const [plan, m] of Object.entries(plans)) {
      const usage = isObject(m) ? m['usage'] : undefined;
      const ai = isObject(m) ? m['ai'] : undefined;
      if (!PLAN.test(plan)) faults.push(`planMargins.${plan}: not a Plan's id`);
      else if (!isObject(m) || !whole(usage, 0, 100_000) || !whole(ai, 0, 100_000)) faults.push(`planMargins.${plan}: not { usage, ai } in basis points from 0`);
      else {
        only(m, ['usage', 'ai'], `planMargins.${plan}.`, faults);
        planMargins[plan] = { usage, ai };
      }
    }
  if (faults.length > 0) return { faults: faults.slice(0, 20) };
  return { book: { version, validFrom, items }, supplier: pricing, planMargins };
}

export function readPriceList(file: string): PriceList {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`The price list ${file} could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const list = parsePriceList(json);
  if ('faults' in list) throw new Error(`The price list ${file} is not one: ${list.faults.join('; ')}`);
  return list;
}

export function priceListFrom(env: Readonly<Record<string, string | undefined>>, environment: string, cloudFile: string = CLOUD_PRICE_LIST): PriceList {
  const named = env['MADOS_PRICE_LIST']?.trim() ?? '';
  if (named !== '') return readPriceList(named);
  if (!OUR_CLOUD.has(environment)) return PROVIDER_COSTS;
  if (!existsSync(cloudFile)) throw new Error(`No price list: MADOS_ENVIRONMENT=${environment} needs ${cloudFile} or MADOS_PRICE_LIST, so that nothing is priced at cost`);
  return readPriceList(cloudFile);
}
