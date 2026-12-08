// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { takeDue } from '@mados/engine';
import type { JsonObject } from '@mados/outbox';
import { MOVED_SINCE, PRINCIPALS, UNDO_TOOL, findRecords, json, notFound, one, rowSnapshot, rows, standardValues, takeAgain, takeRecords, visibleRecord, withoutSecrets, type FilePut, type Place, type RecordUndoTarget } from '@mados/record-core';
import { linkOrigin, withFooter, type LinkHost } from '@mados/shared';
import { CostKnown, ToolError, appLink, defineTool, notByAPerson, type CostEstimate, type GuidePrice, type PrincipalKind, type RoleAction, type ToolContext, type ToolDefinition } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { InvoicingStored } from './invoicing.ts';
import type { PaymentMethodKind, PaymentProvider } from './providers.ts';

export const MODULE = 'payments';

export const STAFF: readonly PrincipalKind[] = PRINCIPALS;
export const STAFF_AND_VISITORS: readonly PrincipalKind[] = [...PRINCIPALS, 'visitor'];

export async function pageExpiry(db: ClientBase): Promise<Date> {
  const at = (await db.query<{ at: Date }>('SELECT payments.page_expiry() AS at')).rows[0]?.at;
  if (at === undefined) throw new Error('the database gave no time');
  return at;
}

export const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Money moved and documents issued belong to one Sub-account and are never copied.' } as const;
export const CATALOGUE = { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'Snapshots copy the catalogue and settings; Shared items do not link them.' } as const;

export interface SaleCharge {
  sellerAccountId: string;
  paymentAccountId: string;
  providerPaymentId: string;
  buyerAccountId: string;
  reference: string;
  amountMicros: number;
  currency: string;
}

export interface Deps {
  providers: ReadonlyMap<string, PaymentProvider>;
  providerAccountOf(paymentAccountId: string): Promise<string | null>;
  recordSaleCharge(charge: SaleCharge): Promise<void>;
  saleChargeFailed(charge: Pick<SaleCharge, 'sellerAccountId' | 'paymentAccountId' | 'providerPaymentId'>): Promise<boolean>;
  accountPaymentAccount(accountId: string, paymentAccountId: string, includeUnavailable?: boolean): Promise<{ provider: string; providerAccountId: string; ready: boolean } | null>;
  sellingAccount(accountId: string, subAccountId: string): Promise<string | null>;
  payOrigin: string;
  linkHost: LinkHost | null;
  files: FilePut | null;
  media?: ((url: string) => Promise<Response | null>) | undefined;
}

export interface PageLinks {
  invoice(token: string): string;
  estimate(token: string): string;
  paymentLink(token: string): string;
  card(token: string): string;
  document(token: string): string;
  checkout(id: string): string;
}

export async function pageLinks(deps: Deps, place: Place): Promise<PageLinks> {
  const origin = await linkOrigin(deps.linkHost, place, deps.payOrigin);
  return {
    invoice: (t) => appLink(origin, `/invoices/${t}`),
    estimate: (t) => appLink(origin, `/estimates/${t}`),
    paymentLink: (t) => appLink(origin, `/links/${t}`),
    card: (t) => appLink(origin, `/cards/${t}`),
    document: (t) => appLink(origin, `/documents/${t}`),
    checkout: (id) => appLink(origin, `/checkouts/${id}`),
  };
}

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy' | 'permission';

export function payerAnswer<T>(context: ToolContext, answer: T): T {
  if (context.tenant.principal.kind !== 'visitor' || (context.via?.length ?? 0) > 0 || answer === null || typeof answer !== 'object') return answer;
  const out = { ...answer } as Record<string, unknown>;
  if ('contactId' in out) out['contactId'] = null;
  for (const part of ['checkout', 'order', 'payment']) {
    const value = out[part];
    if (value !== null && typeof value === 'object' && 'contactId' in value) out[part] = { ...value, contactId: null };
  }
  return out as T;
}

export function toPayer<I extends z.ZodObject, O extends z.ZodObject>(tool: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return { ...tool, handler: async (input, context) => payerAnswer(context, await tool.handler(input, context)) };
}

export function payTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Exclude<Defaults, 'permission'>>> & { action: RoleAction },
): ToolDefinition<I, O> {
  const { action, ...rest } = definition;
  const undo =
    rest.undo ??
    (rest.actionClass === 'reversible'
      ? { tool: UNDO_TOOL }
      : rest.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : rest.actionClass === 'compensatable'
          ? { none: 'Money that moved is corrected by a new action, such as a refund or a void.' }
          : { none: 'What was sent, signed or disclosed cannot be taken back.' });
  return defineTool({
    scope: 'sub-account',
    caps: {},
    spends: false,
    principals: STAFF,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: NOT_COPIED,
    ...rest,
    permission: { module: MODULE, action },
    undo,
  });
}

export function dbOf(context: ToolContext): ClientBase {
  if (!context.db) throw new Error('Payments tools run on the database; give the runtime one.');
  return context.db;
}

export function placeOf(context: ToolContext): Place {
  const { subAccountId, accountId } = context.tenant;
  if (subAccountId === null) throw new ToolError({ code: 'invalid_input', message: 'Payments of a Sub-account run in that Sub-account; choose one.' });
  return { subAccountId, accountId };
}

export function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export { notFound, one, rows };

export function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function day(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

export interface Clock {
  now(): number;
}

export function today(clock: Clock): string {
  return day(new Date(clock.now()));
}

export function token(): string {
  return randomBytes(24).toString('base64url');
}

export const num = (value: unknown): number => Number(value ?? 0);

export const eachOnce = <T extends string>(channels: readonly T[]): T[] => [...new Set(channels)];

export const KIND_TABLES = {
  'payment-account': 'accounts',
  'payment-settings': 'settings',
  product: 'products',
  price: 'prices',
  variant: 'variants',
  'tax-rate': 'tax_rates',
  coupon: 'coupons',
  'shipping-rate': 'shipping_rates',
  invoice: 'invoices',
  payment: 'payments',
  refund: 'refunds',
  'saved-card': 'cards',
  'card-link': 'card_links',
  'gift-card': 'gift_cards',
  'payment-link': 'links',
  cart: 'carts',
  checkout: 'checkouts',
  order: 'orders',
  subscription: 'subscriptions',
  'invoice-schedule': 'schedules',
  estimate: 'estimates',
  'payment-export': 'exports',
  'account-sale': 'account_sales',
  'document-template': 'document_templates',
  'invoice-template': 'invoice_templates',
  document: 'documents',
  'document-recipient': 'document_recipients',
  'product-review': 'product_reviews',
  'order-review-link': 'order_review_links',
} as const;
export type LineKind = keyof typeof KIND_TABLES;

export interface Snap {
  value: JsonObject;
  version: number;
}

export interface RowPlace {
  subAccountId: string | null;
  accountId: string;
}

export async function snap(db: ClientBase, kind: LineKind, place: RowPlace, id: string, options: { lock?: boolean } = {}): Promise<Snap | null> {
  const row = await one<{ value: JsonObject; version: string }>(
    db,
    `SELECT to_jsonb(t) - 'version' AS value, t.version FROM payments.${KIND_TABLES[kind]} t
      WHERE t.sub_account_id IS NOT DISTINCT FROM $1::uuid AND t.account_id = $2 AND t.id = $3${options.lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  return row ? { value: row.value, version: Number(row.version) } : null;
}

function lineState(kind: LineKind, value: JsonObject): JsonObject {
  const recipients = value['recipients'];
  if (kind !== 'estimate' || !Array.isArray(recipients)) return value;
  return {
    ...value,
    recipients: recipients.map((r) => (r !== null && typeof r === 'object' && !Array.isArray(r) ? Object.fromEntries(Object.entries(r).filter(([key]) => key !== 'token')) : r)),
  };
}

export function logged(context: ToolContext, kind: LineKind, id: string, subAccountId: string | null, before: Snap | null, after: Snap): void {
  context.activity.change({
    recordKind: kind,
    recordId: id,
    ...(subAccountId === null ? {} : { subAccountId }),
    before: before === null ? null : json(rowSnapshot(`payments.${KIND_TABLES[kind]}`, lineState(kind, before.value))),
    after: json(rowSnapshot(`payments.${KIND_TABLES[kind]}`, lineState(kind, after.value))),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function buyerLoggedAs(_context: ToolContext, _place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  const gone = ['email', 'phone', 'address'].filter((key) => hidden.has(key));
  if (gone.length === 0 || snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return Promise.resolve(snapshot);
  const without = (value: object): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([key]) => !gone.includes(key)));
  const row = without(snapshot);
  const customer = row['customer'];
  if (customer !== null && typeof customer === 'object' && !Array.isArray(customer)) row['customer'] = without(customer);
  return Promise.resolve(row);
}

export async function logRow(context: ToolContext, kind: LineKind, place: RowPlace, id: string, before: Snap | null): Promise<Snap> {
  const after = await snap(dbOf(context), kind, place, id);
  if (!after) throw new Error(`the ${kind} ${id} vanished during its change`);
  logged(context, kind, id, place.subAccountId, before, after);
  return after;
}

const columnCache = new Map<string, Promise<string[]>>();

const NOT_RESTORED: Readonly<Record<string, readonly string[]>> = {
  invoices: ['last_viewed_event_at'],
  estimates: ['viewed_events'],
  subscriptions: ['created_told_at'],
};

async function restorable(db: ClientBase, table: string): Promise<string[]> {
  let found = columnCache.get(table);
  if (!found) {
    found = rows<{ column_name: string }>(
      db,
      `SELECT a.attname AS column_name FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = format('payments.%I', $1::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(a.attrelid, a.attnum, 'UPDATE')
        ORDER BY a.attnum`,
      [table],
    ).then((list) => list.map((c) => c.column_name).filter((c) => !['sub_account_id', 'account_id', 'id', 'version'].includes(c) && !NOT_RESTORED[table]?.includes(c)));
    columnCache.set(table, found);
  }
  return found;
}

export function rowUndoTarget(kind: LineKind): RecordUndoTarget {
  const table = KIND_TABLES[kind];
  return {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, `SELECT version FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [
        place.subAccountId,
        place.accountId,
        id,
      ]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      if (state === null) {
        const row = await one<{ version: string }>(
          db,
          `UPDATE payments.${table} SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
          [place.subAccountId, place.accountId, id],
        );
        if (kind === 'invoice' || kind === 'estimate' || kind === 'order') await giveNumberBack(db, place, kind, table, id);
        return { version: Number(row?.version ?? 0) };
      }
      if ((kind === 'invoice' || kind === 'estimate' || kind === 'order') && typeof state === 'object' && !Array.isArray(state)) {
        state = await takeNumberAgain(db, place, kind, table, id, state as JsonObject);
      }
      const values = typeof state === 'object' && !Array.isArray(state) ? withoutSecrets(state as JsonObject) : {};
      const columns = (await restorable(db, table)).filter((c) => c in values);
      const list = columns.map((c) => `"${c}"`).join(', ');
      const row = await one<{ version: string }>(
        db,
        `UPDATE payments.${table} t SET (${list}) = (SELECT ${list} FROM jsonb_populate_record(NULL::payments.${table}, $4::jsonb)), version = t.version + 1
          WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = $3 RETURNING t.version`,
        [place.subAccountId, place.accountId, id, JSON.stringify(values)],
      );
      return { version: Number(row?.version ?? 0) };
    },
  };
}

export function undoTargets(): Record<string, RecordUndoTarget> {
  const out: Record<string, RecordUndoTarget> = {};
  for (const kind of Object.keys(KIND_TABLES) as LineKind[]) out[kind] = rowUndoTarget(kind);
  return out;
}

const PREFIX = { invoice: 'INV', estimate: 'EST', order: 'ORD' } as const;

export async function nextNumber(db: ClientBase, place: Place, kind: keyof typeof PREFIX, prefix?: string | null): Promise<string> {
  const row = await one<{ last: string }>(
    db,
    `INSERT INTO payments.sequences (sub_account_id, account_id, kind, last) VALUES ($1, $2, $3, 1)
     ON CONFLICT (sub_account_id, account_id, kind) DO UPDATE SET last = payments.sequences.last + 1 RETURNING last`,
    [place.subAccountId, place.accountId, kind],
  );
  return `${prefix ?? `${PREFIX[kind]}-`}${String(row?.last ?? 1).padStart(6, '0')}`;
}

export const NUMBER_PREFIX = /^[A-Za-z0-9 ._/#-]{0,19}[A-Za-z ._/#-]$/;

export function numberDigits(number: string, kind: keyof typeof PREFIX = 'invoice'): string | null {
  return (kind === 'order' ? /^[A-Z]+-(\d+)$/ : /^[^~]*?(\d+)$/).exec(number)?.[1] ?? null;
}

export function renumbered(number: string, prefix: string): string {
  const digits = numberDigits(number);
  return digits === null ? number : `${prefix}${digits}`;
}

async function giveNumberBack(db: ClientBase, place: Place, kind: keyof typeof PREFIX, table: string, id: string): Promise<void> {
  const made = await one<{ number: string }>(db, `SELECT number FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  const digits = made ? numberDigits(made.number, kind) : null;
  if (digits === null) return;
  const taken = Number(digits);
  const statement =
    taken === 1
      ? `DELETE FROM payments.sequences WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND last = $4`
      : `UPDATE payments.sequences SET last = last - 1 WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND last = $4`;
  const given = await db.query(statement, [place.subAccountId, place.accountId, kind, taken]);
  if (given.rowCount === 1) {
    await db.query(`UPDATE payments.${table} SET number = number || '~' || id WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
  }
}

async function takeNumberAgain(db: ClientBase, place: Place, kind: keyof typeof PREFIX, table: string, id: string, state: JsonObject): Promise<JsonObject> {
  const wanted = typeof state['number'] === 'string' ? state['number'] : null;
  const digits = wanted === null ? null : numberDigits(wanted, kind);
  if (wanted === null || digits === null) return state;
  await db.query(
    `INSERT INTO payments.sequences (sub_account_id, account_id, kind, last) VALUES ($1, $2, $3, $4)
     ON CONFLICT (sub_account_id, account_id, kind) DO UPDATE SET last = greatest(payments.sequences.last, excluded.last)`,
    [place.subAccountId, place.accountId, kind, Number(digits)],
  );
  const holder = await one<{ id: string }>(
    db,
    `SELECT id FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2 AND id <> $3
        AND number ~ $4 AND substring(number from '([0-9]+)$')::numeric = $5::numeric LIMIT 1`,
    [place.subAccountId, place.accountId, id, kind === 'order' ? '^[A-Z]+-[0-9]+$' : '^[^~]*[0-9]$', digits],
  );
  if (!holder) return state;
  return { ...state, number: await nextNumber(db, place, kind, wanted.slice(0, wanted.length - digits.length)) };
}

export interface SettingsRow {
  id: string | null;
  prices_include_tax: boolean;
  automatic_tax: boolean;
  reminder_days: number[];
  late_fee_micros: string | null;
  late_fee_currency: string | null;
  late_fee_after_days: number | null;
  retry_days: number[];
  retry_then_cancel: boolean;
  methods: { invoices: PaymentMethodKind[]; links: PaymentMethodKind[]; forms: PaymentMethodKind[] };
  guest_checkout: boolean;
  manual_methods?: unknown;
  manual_release_days?: number;
  invoicing?: InvoicingStored;
  checkout_theme?: unknown;
}

export const maskedGiftCode = (code: string): string => `•••• ${code.slice(-4)}`;

export const DEFAULT_SETTINGS: SettingsRow = {
  id: null,
  prices_include_tax: false,
  automatic_tax: false,
  reminder_days: [],
  late_fee_micros: null,
  late_fee_currency: null,
  late_fee_after_days: null,
  retry_days: [1, 3, 5],
  retry_then_cancel: true,
  methods: { invoices: ['card'], links: ['card'], forms: ['card'] },
  guest_checkout: true,
};

export async function settingsOf(db: ClientBase, place: Place, options: { lock?: boolean } = {}): Promise<SettingsRow> {
  const row = await one<SettingsRow>(db, `SELECT * FROM payments.settings WHERE sub_account_id = $1 AND account_id = $2${options.lock ? ' FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
  ]);
  return row ?? DEFAULT_SETTINGS;
}

export interface AccountRow {
  account_id: string;
  id: string;
  sub_account_id: string | null;
  provider: string;
  provider_account_id: string;
  label: string | null;
  status: 'onboarding' | 'ready' | 'disconnected';
  requirements: string[];
  losses_carried_by: 'provider' | 'platform' | null;
  is_default: boolean;
  processing_fee?: unknown;
  created_at: Date;
  deleted_at: Date | null;
  version: string;
}

export async function accountOf(db: ClientBase, tenant: { accountId: string; subAccountId: string | null }, id: string, options: { lock?: boolean } = {}): Promise<AccountRow | null> {
  return (
    (await one<AccountRow>(
      db,
      `SELECT * FROM payments.accounts WHERE account_id = $1 AND id = $2 AND sub_account_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL${options.lock ? ' FOR UPDATE' : ''}`,
      [tenant.accountId, id, tenant.subAccountId],
    )) ?? null
  );
}

export function canTakePayments(account: Pick<AccountRow, 'status'>): boolean {
  return account.status === 'ready';
}

export const NO_PAYMENT_ACCOUNT = 'This Sub-account has no ready Payment account, so it cannot ask anyone to pay: connect one in Payments first.';

export function payableOn<T extends AccountRow>(account: T | null, path?: string): T;
export function payableOn<T extends AccountRow>(account: T | null, path: string | undefined, by: { byHand: boolean }): T | null;
export function payableOn<T extends AccountRow>(account: T | null, path = 'paymentAccountId', by?: { byHand: boolean }): T | null {
  if (account === null) {
    if (by?.byHand === true) return null;
    throw invalid(path, NO_PAYMENT_ACCOUNT);
  }
  if (!canTakePayments(account)) {
    throw invalid(path, `That Payment account cannot take payments: ${account.status === 'disconnected' ? 'it was disconnected' : 'the provider has not finished setting it up'}.`);
  }
  return account;
}

export async function salesAccount(db: ClientBase, place: Place): Promise<AccountRow | null> {
  return (
    (await one<AccountRow>(
      db,
      `SELECT * FROM payments.accounts WHERE account_id = $1 AND sub_account_id = $2 AND status = 'ready' AND deleted_at IS NULL
        ORDER BY is_default DESC, created_at, id LIMIT 1`,
      [place.accountId, place.subAccountId],
    )) ?? null
  );
}

export function providerOf(deps: Deps, id: string): PaymentProvider {
  const provider = deps.providers.get(id);
  if (!provider) throw new Error(`No payment provider ${id} is plugged in.`);
  return provider;
}

export function methodsOf(deps: Deps, account: Pick<AccountRow, 'provider'> | null): readonly PaymentMethodKind[] {
  if (!account) return ['card'];
  return deps.providers.get(account.provider)?.methods ?? ['card'];
}

export interface ContactInfo {
  id: string;
  email: string | null;
  phone: string | null;
  city: string | null;
  name: string;
}

async function contactValues(db: ClientBase, place: Place, id: string): Promise<ContactInfo | null> {
  const values = (await standardValues(db, place, 'contact', [id], ['email', 'phone', 'city', 'firstName', 'lastName'])).get(id);
  if (!values) return null;
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
  return {
    id,
    email: str(values['email']),
    phone: str(values['phone']),
    city: str(values['city']),
    name: [str(values['firstName']), str(values['lastName'])].filter(Boolean).join(' '),
  };
}

export async function visibleContact(context: ToolContext, place: Place, id: string): Promise<ContactInfo> {
  const record = await visibleRecord(context, place, id);
  if (record.kind !== 'contact') throw notFound();
  const info = await contactValues(dbOf(context), place, id);
  if (!info) throw notFound();
  return info;
}

export async function contactInfo(db: ClientBase, place: Place, id: string | null): Promise<ContactInfo | null> {
  if (id === null) return null;
  return contactValues(db, place, id);
}

export async function takeReferenced(context: ToolContext, place: Place, ids: readonly (string | null | undefined)[], changes: readonly string[] = []): Promise<void> {
  await takeRecords(
    dbOf(context),
    place,
    [...ids, ...changes].filter((id): id is string => typeof id === 'string' && id !== ''),
    changes,
  );
}

export type NamingKind = 'invoice' | 'payment' | 'order' | 'checkout' | 'subscription' | 'invoice-schedule' | 'saved-card' | 'gift-card' | 'card-link' | 'estimate' | 'document' | 'product-review';

export async function recordsNamed(db: ClientBase, place: Place, kind: NamingKind, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const of = (table: string, column: string, by = 'id') =>
    `SELECT t.${column}::text AS id FROM payments.${table} t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.${by} = ANY ($3::uuid[])`;
  const sql =
    kind === 'estimate'
      ? `SELECT r.value->>'contactId' AS id FROM payments.estimates t CROSS JOIN LATERAL jsonb_array_elements(t.recipients) r
          WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = ANY ($3::uuid[])`
      : kind === 'document'
        ? `${of('document_recipients', 'contact_id', 'document_id')} UNION ${of('documents', 'record_id')}`
        : kind === 'checkout'
          ? `${of('checkouts', 'contact_id')} UNION ${of('orders', 'contact_id', 'checkout_id')}`
          : of(KIND_TABLES[kind], 'contact_id');
  const found = await rows<{ id: string | null }>(db, sql, [place.subAccountId, place.accountId, [...new Set(ids)]]);
  return [...new Set(found.flatMap((r) => (r.id === null || r.id === '' ? [] : [r.id])))];
}

export async function lockUnder<R>(
  context: ToolContext,
  place: Place,
  kind: NamingKind,
  ids: string | readonly string[],
  lock: () => Promise<R>,
  also: readonly (string | null | undefined)[] = [],
  changes: readonly string[] = [],
): Promise<R> {
  const db = dbOf(context);
  const rowIds = typeof ids === 'string' ? [ids] : ids;
  const taken = new Set<string | null | undefined>([...(await recordsNamed(db, place, kind, rowIds)), ...also]);
  await takeReferenced(context, place, [...taken], changes);
  const locked = await lock();
  if ((await recordsNamed(db, place, kind, rowIds)).some((id) => !taken.has(id))) throw gaveWay();
  return locked;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function retakeUnder<R>(
  context: ToolContext,
  place: Place,
  kind: NamingKind,
  ids: string | readonly string[],
  lock: () => Promise<R>,
  named: () => Promise<{ also: readonly (string | null | undefined)[]; changes: readonly string[] }>,
): Promise<R> {
  const db = dbOf(context);
  const rowIds = typeof ids === 'string' ? [ids] : ids;
  return takeAgain(db, GAVE_WAY, async () => {
    const asked = await named();
    const taken = new Set<string | null | undefined>([...(await recordsNamed(db, place, kind, rowIds)), ...asked.also]);
    await takeReferenced(context, place, [...taken], asked.changes);
    const locked = await lock();
    const again = await named();
    const moved =
      (await recordsNamed(db, place, kind, rowIds)).some((id) => !taken.has(id)) || again.also.some((id) => typeof id === 'string' && !taken.has(id)) || again.changes.some((id) => !asked.changes.includes(id));
    return moved ? MOVED_SINCE : locked;
  });
}

export async function dueUnder<R>(
  context: ToolContext,
  place: Place,
  eventId: string,
  kind: NamingKind,
  id: string | null,
  lock: (id: string) => Promise<R | null>,
): Promise<{ due: boolean; row: R | null }> {
  const db = dbOf(context);
  const rowId = id !== null && UUID.test(id) ? id : null;
  const named = rowId === null ? [] : await recordsNamed(db, place, kind, [rowId]);
  await takeReferenced(context, place, named);
  if (!(await takeDue(db, eventId))) return { due: false, row: null };
  return { due: true, row: rowId === null ? null : await lockUnder(context, place, kind, rowId, () => lock(rowId), named) };
}

export function gaveWay(): ToolError {
  return new ToolError({ code: 'operation_in_progress', message: GAVE_WAY, retryAfterSeconds: 1 });
}

export const GAVE_WAY = 'This call met another changing the same things at once and gave way; nothing was changed. Send it again with the same operation id.';

export async function stillLive(db: ClientBase, place: Place, id: string): Promise<boolean> {
  return (await findRecords(db, place, [id])).get(id)?.deletedAt === null;
}

export const SEND_MESSAGE = 'conversations.send';
export const SMS_ESTIMATE = 'phone.sms.estimate';

export function textsEstimate(price: GuidePrice | undefined, texts: number, description: string): CostEstimate {
  let one = 10_000;
  try {
    if (price !== undefined) one = price('sms.out', 1);
  } catch {
  }
  return { amountMicros: texts * one, currency: 'USD', description: texts === 0 ? description : `${description}, a US segment each: texts abroad cost more` };
}

export async function priceTexts(context: ToolContext, texts: readonly { contactId: string; to: string | null; body: string }[]): Promise<void> {
  const estimate = context.costEstimate;
  if (!notByAPerson(context) || estimate === null || texts.length === 0) return;
  let total = 0;
  for (const text of texts) {
    const ask = (body: string) => context.tools.call(SMS_ESTIMATE, { body, contactId: text.contactId, ...(text.to ? { to: text.to } : {}) }, { ourPrices: true });
    const plain = await ask(text.body);
    if (!plain.ok) continue;
    const said = plain.data as { cost: { amountMicros: number; currency: string }; footer: string | null };
    const footed = said.footer === null ? null : await ask(withFooter(text.body, said.footer));
    const cost = footed?.ok === true ? (footed.data as { cost: { amountMicros: number; currency: string } }).cost : said.cost;
    if (cost.currency === estimate.currency) total += cost.amountMicros;
  }
  if (total > estimate.amountMicros) throw new CostKnown({ amountMicros: total, currency: estimate.currency, description: `${estimate.description}, at each text's country and length` });
}

export async function sendToContact(
  context: ToolContext,
  message: {
    contactId: string;
    channel: 'email' | 'sms';
    to: string | null;
    subject: string;
    body: string;
    key?: string;
    email?: { text: string; html: string };
    action?: { label: string; url: string };
  },
): Promise<{ sent: boolean; reason: string | null; stored: boolean; messageId: string | null }> {
  const result = await context.tools.call(
    SEND_MESSAGE,
    {
      contactId: message.contactId,
      channel: message.channel,
      ...(message.to ? { to: message.to } : {}),
      body: message.channel === 'email' && message.email ? message.email.text : message.body,
      purpose: 'informational:receipts',
      ...(message.channel === 'email'
        ? { subject: message.subject, ...(message.email ? { html: message.email.html } : {}), system: message.action === undefined ? {} : { action: message.action } }
        : {}),
    },
    message.key === undefined ? {} : { key: message.key },
  );
  if (result.ok) {
    const message = result.data as { id?: unknown; status?: string; statusDetail?: string | null };
    const messageId = typeof message.id === 'string' ? message.id : null;
    return message.status === 'blocked'
      ? { sent: false, reason: message.statusDetail ?? 'Not sent: the consent check stopped it.', stored: true, messageId }
      : { sent: true, reason: null, stored: true, messageId };
  }
  if (result.error.code === 'approval_required') throw new ToolError(result.error);
  return { sent: false, reason: result.error.message, stored: false, messageId: null };
}

