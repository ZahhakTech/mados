// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Place } from '@mados/record-core';
import { standardValues } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { type AccountRow, type Deps, type SettingsRow, accountOf, invalid, salesAccount, settingsOf } from './common.ts';
import { add, share } from './money.ts';
import { type PaymentProvider, type TaxAddress, taxRateAt } from './providers.ts';
import { type TaxRateRow, taxRates } from './store.ts';

export interface Buyer {
  country: string | null;
  region: string | null;
  city: string | null;
  postalCode: string | null;
}

export const NO_BUYER: Buyer = { country: null, region: null, city: null, postalCode: null };

export interface PlaceOf {
  country?: string | null | undefined;
  region?: string | null | undefined;
  city?: string | null | undefined;
  postalCode?: string | null | undefined;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

export function buyerAt(address: PlaceOf | null | undefined, city: string | null = null): Buyer {
  const country = text(address?.country);
  return { country: country === null ? null : country.toUpperCase(), region: text(address?.region), city: text(address?.city) ?? text(city), postalCode: text(address?.postalCode) };
}

export async function contactBuyer(db: ClientBase, place: Place, contactId: string | null): Promise<Buyer> {
  return (await contactPlace(db, place, contactId)).buyer;
}

async function contactPlace(db: ClientBase, place: Place, contactId: string | null): Promise<{ buyer: Buyer; address: string | null }> {
  if (contactId === null) return { buyer: NO_BUYER, address: null };
  const values = (await standardValues(db, place, 'contact', [contactId], ['address', 'city'])).get(contactId);
  const raw = values?.['address'];
  const address = raw !== null && typeof raw === 'object' ? (raw as PlaceOf) : null;
  const buyer = buyerAt(address, text(values?.['city']));
  return { buyer, address: address === null || text(address.country) === null ? null : key(buyerAt(address)) };
}

const key = (buyer: Buyer): string => JSON.stringify([buyer.country, buyer.region?.toLowerCase() ?? null, buyer.city?.toLowerCase() ?? null, buyer.postalCode?.toUpperCase() ?? null]);

const same = (a: string | null, b: string): boolean => a !== null && a.toLowerCase() === b.toLowerCase();

function fits(rate: TaxRateRow, productId: string | null, buyer: Buyer): number {
  if (rate.product_ids.length > 0 && (productId === null || !rate.product_ids.includes(productId))) return -1;
  if (rate.country !== null) {
    if (buyer.country !== null && !same(buyer.country, rate.country)) return -1;
    if (rate.region !== null && !same(buyer.region, rate.region)) return -1;
    if (rate.city !== null && !same(buyer.city, rate.city)) return -1;
    if (rate.region === null && rate.city === null && buyer.country === null) return -1;
  }
  return (rate.product_ids.length > 0 ? 8 : 0) + (rate.city !== null ? 4 : 0) + (rate.region !== null ? 2 : 0) + (rate.country !== null ? 1 : 0);
}

export function rateFor(rates: readonly TaxRateRow[], productId: string | null, buyer: Buyer): TaxRateRow | null {
  let best: TaxRateRow | null = null;
  let score = -1;
  for (const rate of rates) {
    const s = fits(rate, productId, buyer);
    if (s > score) {
      best = rate;
      score = s;
    }
  }
  return best;
}

export interface AutoTax {
  label: string;
  rateAt(buyer: Buyer, currency: string): Promise<number>;
}

const AUTO_RATE_MS = 10 * 60_000;
const AUTO_RATES_KEPT = 5_000;
const autoRates = new Map<string, { at: number; bps: number }>();

const taxAddress = (buyer: Buyer): TaxAddress | null => (buyer.country === null ? null : { country: buyer.country, region: buyer.region, postalCode: buyer.postalCode });

function autoTax(provider: PaymentProvider, account: AccountRow): AutoTax {
  return {
    label: `${provider.title} tax`,
    async rateAt(buyer, currency) {
      const address = taxAddress(buyer);
      const k = JSON.stringify([provider.id, account.provider_account_id, currency, address]);
      const kept = autoRates.get(k);
      if (kept && performance.now() - kept.at < AUTO_RATE_MS) return kept.bps;
      const bps = await taxRateAt(provider, { currency, address, providerAccountId: account.provider_account_id });
      if (autoRates.size >= AUTO_RATES_KEPT) autoRates.delete(autoRates.keys().next().value ?? '');
      autoRates.set(k, { at: performance.now(), bps });
      return bps;
    },
  };
}

export interface TaxBook {
  rates: readonly TaxRateRow[];
  inclusive: boolean;
  automatic: AutoTax | null;
}

export async function taxBook(db: ClientBase, place: Place, options: { settings?: SettingsRow; deps?: Deps; paymentAccountId?: string | null; automatic?: boolean | null } = {}): Promise<TaxBook> {
  const settings = options.settings ?? (await settingsOf(db, place));
  let automatic: AutoTax | null = null;
  if ((options.automatic ?? settings.automatic_tax) && options.deps) {
    const account =
      options.paymentAccountId === undefined || options.paymentAccountId === null
        ? await salesAccount(db, place)
        : await accountOf(db, { accountId: place.accountId, subAccountId: place.subAccountId }, options.paymentAccountId);
    const provider = account ? options.deps.providers.get(account.provider) : undefined;
    if (account && provider?.tax) automatic = autoTax(provider, account);
    else if (options.automatic === true) throw invalid('automaticTax', account ? "This Payment account's provider does not work tax out, so tax here comes from the tax rates." : 'Automatic tax needs a ready Payment account whose provider works tax out.');
  }
  return { rates: await taxRates(db, place), inclusive: settings.prices_include_tax, automatic };
}

export interface LineTax {
  rateId: string | null;
  label: string;
  rateBps: number;
  inclusive: boolean;
  amountMicros: number;
}

export function taxOf(amountMicros: number, rateBps: number, inclusive: boolean, currency: string): number {
  if (rateBps === 0 || amountMicros <= 0) return 0;
  return inclusive ? share(amountMicros, rateBps, 10_000 + rateBps, currency) : share(amountMicros, rateBps, 10_000, currency);
}

export function withTax(amountMicros: number, tax: Pick<LineTax, 'amountMicros' | 'inclusive'>, currency: string, path = 'amount'): number {
  return tax.inclusive ? amountMicros : add({ amountMicros, currency }, { amountMicros: tax.amountMicros, currency }, path).amountMicros;
}

async function bookRate(book: TaxBook, productId: string | null, buyer: Buyer, currency: string): Promise<{ rateId: string | null; label: string; rateBps: number; source: TaxSource }> {
  if (book.automatic) return { rateId: null, label: book.automatic.label, rateBps: await book.automatic.rateAt(buyer, currency), source: 'automatic' };
  const rate = rateFor(book.rates, productId, buyer);
  return { rateId: rate?.id ?? null, label: rate?.label ?? '', rateBps: rate?.rate_bps ?? 0, source: 'rates' };
}

export async function saleTax(book: TaxBook, line: { productId: string | null; amountMicros: number; currency: string; rate?: TaxRateRow }, buyer: Buyer): Promise<LineTax> {
  const rate = line.rate === undefined ? await bookRate(book, line.productId, buyer, line.currency) : { rateId: line.rate.id, label: line.rate.label, rateBps: line.rate.rate_bps };
  return { rateId: rate.rateId, label: rate.label, rateBps: rate.rateBps, inclusive: book.inclusive, amountMicros: taxOf(line.amountMicros, rate.rateBps, book.inclusive, line.currency) };
}

export type TaxSource = 'rates' | 'automatic';

export interface TaxBasis {
  buyer: Buyer;
  contactAddress: string | null;
  inclusive: boolean;
  source: TaxSource;
  rateId: string | null;
  label: string;
  rateBps: number;
}

export async function startBasis(
  db: ClientBase,
  place: Place,
  book: TaxBook,
  sale: { contactId: string | null; productId: string; currency: string; buyer?: Buyer | null },
): Promise<TaxBasis> {
  const contact = await contactPlace(db, place, sale.contactId);
  const buyer = sale.buyer ?? contact.buyer;
  return { buyer, contactAddress: contact.address, inclusive: book.inclusive, ...(await bookRate(book, sale.productId, buyer, sale.currency)) };
}

export function basisOf(kept: unknown): TaxBasis | null {
  if (kept === null || typeof kept !== 'object') return null;
  const b = kept as Partial<Record<keyof TaxBasis, unknown>>;
  if (typeof b.inclusive !== 'boolean' || b.buyer === null || typeof b.buyer !== 'object') return null;
  return {
    buyer: buyerAt(b.buyer),
    contactAddress: typeof b.contactAddress === 'string' ? b.contactAddress : null,
    inclusive: b.inclusive,
    source: b.source === 'automatic' ? 'automatic' : 'rates',
    rateId: typeof b.rateId === 'string' ? b.rateId : null,
    label: typeof b.label === 'string' ? b.label : '',
    rateBps: typeof b.rateBps === 'number' ? b.rateBps : 0,
  };
}

export async function chargeBasis(
  db: ClientBase,
  place: Place,
  book: TaxBook,
  row: { contact_id: string; checkout_id: string | null; tax_basis: unknown },
  sale: { productId: string; currency: string },
): Promise<TaxBasis> {
  const kept = basisOf(row.tax_basis);
  const contact = await contactPlace(db, place, row.contact_id);
  let buyer: Buyer;
  if (kept === null) buyer = (await checkoutBuyer(db, place, row.checkout_id)) ?? contact.buyer;
  else if (contact.address !== null && contact.address !== kept.contactAddress) buyer = contact.buyer;
  else buyer = kept.buyer;
  const inclusive = kept?.inclusive ?? book.inclusive;
  const base = { buyer, contactAddress: contact.address, inclusive };
  if (book.automatic && kept?.source === 'automatic' && key(kept.buyer) === key(buyer)) return { ...base, source: 'automatic', rateId: null, label: kept.label, rateBps: kept.rateBps };
  try {
    return { ...base, ...(await bookRate(book, sale.productId, buyer, sale.currency)) };
  } catch (error) {
    if (kept === null || !book.automatic) throw error;
    return { ...base, source: kept.source, rateId: kept.rateId, label: kept.label, rateBps: kept.rateBps };
  }
}

async function checkoutBuyer(db: ClientBase, place: Place, checkoutId: string | null): Promise<Buyer | null> {
  if (checkoutId === null) return null;
  const { rows } = await db.query<{ address: PlaceOf | null }>("SELECT customer -> 'address' AS address FROM payments.checkouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [
    place.subAccountId,
    place.accountId,
    checkoutId,
  ]);
  const address = rows[0]?.address ?? null;
  return address === null || text(address.country) === null ? null : buyerAt(address);
}

export function basisTax(basis: TaxBasis, amountMicros: number, currency: string): LineTax {
  return { rateId: basis.rateId, label: basis.label, rateBps: basis.rateBps, inclusive: basis.inclusive, amountMicros: taxOf(amountMicros, basis.rateBps, basis.inclusive, currency) };
}
