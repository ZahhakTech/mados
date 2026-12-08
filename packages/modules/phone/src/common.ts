// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, dbOf, findRecords, invalid, json, kindSpec, notFound, phoneCountry, placeOf, recordNames, recordTool, seesRecord, type Place, type FilePut } from '@mados/record-core';
import { DEFAULT_PHONE_COUNTRY, dialablePhone, normalisePhone } from '@mados/shared/phone';
import { isRecordVisible, notByAPerson, readerAs, recordUsage, seesNothing, ToolError, type CallResult, type GuidePrice, type RecordVisibility, type ToolContext, type ToolDefinition, type UsageRecord } from '@mados/tools';
import type { TenantDatabase } from '@mados/db';
import { holdOutsideSendLimit } from '@mados/engine';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { Carrier } from './carrier.ts';
import { monthItem } from './prices.ts';
import type { NumberType } from './schemas.ts';
import { whereOf, type Where } from './store.ts';

export { dbOf, invalid, json, notFound, placeOf };

export interface Deps {
  carrier: Carrier;
  now: () => number;
  db: TenantDatabase;
  files?: FilePut & { get(place: Place, key: string): Promise<Buffer | null> };
  links?: { publicUrl(place: Place, fileId: string): string };
  guidePrice?: (item: string, units: number) => number;
  pricing?: Pricing;
  prices?: () => CallPrices | null;
}

export interface Pricing {
  cost(r: { accountId: string; subAccountId: string | null; item: string; quantity: number }): Promise<{ ours: Money; theirs: Money | null }>;
  ours?(accountId: string, asks: readonly { item: string; units: number }[]): Promise<(number | null)[]>;
  client?(accountId: string, subAccountId: string, asks: readonly { item: string; units: number }[]): Promise<(Money | null)[] | null>;
}
export type Money = { amountMicros: number; currency: string };

export async function shownTo(deps: Pick<Deps, 'pricing'>, tenant: { accountId: string; subAccountId: string | null }, asks: readonly { item: string; units: number }[], ours: readonly (Money | null)[]): Promise<(Money | null)[]> {
  if (tenant.subAccountId === null || deps.pricing?.client === undefined) return [...ours];
  const client = await deps.pricing.client(tenant.accountId, tenant.subAccountId, asks).catch(() => asks.map(() => null));
  return client ?? [...ours];
}

export const LOOKUP_ASK = { item: 'lookup', units: 1 } as const;

export const pricedWith = <D extends Pick<Deps, 'guidePrice'>>(deps: D, price: GuidePrice | undefined): D => (price === undefined ? deps : { ...deps, guidePrice: price });

export function guideFee(deps: Deps, item: string): number | null {
  try {
    return deps.guidePrice?.(item, 1) ?? null;
  } catch {
    return null;
  }
}

export function pricedAt(deps: Pick<Deps, 'guidePrice'>, item: string, units: number): number | null {
  try {
    return deps.guidePrice === undefined ? null : deps.guidePrice(item, units);
  } catch {
    return null;
  }
}

export async function pricedFor(deps: Pick<Deps, 'guidePrice' | 'pricing'>, accountId: string, asks: readonly { item: string; units: number }[]): Promise<(number | null)[]> {
  const got = deps.pricing?.ours === undefined ? null : await deps.pricing.ours(accountId, asks).catch(() => null);
  return got ?? asks.map((a) => pricedAt(deps, a.item, a.units));
}

export interface CallPrices {
  route(service: string, to: string, from: string | null): string | null;
  imports(prefix: string): boolean;
  imported?(scope: string): boolean;
  legApart?(item: string, at: string): boolean;
}

export const RECORDING_FILE = 'phone-call-recording';
export const GREETING_FILE = 'phone-greeting';
export const GREETING_AUDIO_TYPES = ['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave'];

export const MODULE = 'phone';
export const SETTINGS = { module: MODULE, action: 'manage-settings' } as const;
export const PHONE_VIEW = { module: MODULE, action: 'view' } as const;
export const SEND = { module: 'conversations', action: 'send' } as const;
export const CONVERSATIONS_VIEW = { module: 'conversations', action: 'view' } as const;
export const CONVERSATIONS_EDIT = { module: 'conversations', action: 'edit' } as const;

export const CONFIGURATION = { snapshots: 'copy', sharedItems: 'link' } as const;
export const CALL_DATA = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Calls and carrier registrations belong to one Sub-account and its carrier account.' } as const;

export function phoneTool<I extends z.ZodObject, O extends z.ZodObject>(definition: Parameters<typeof recordTool<I, O>>[0]): ToolDefinition<I, O> {
  return recordTool<I, O>({ copy: CALL_DATA, ...definition });
}

export const USD = 'USD';
export const money = (amountMicros: number) => ({ amountMicros, currency: USD });

export const PRICES = {
  lookup: 8_000,
  campaign: 15_000_000,
  callMinute: 14_000,
  callBlockMinutes: 5,
  drop: 13_000,
} as const;

export const nowIso = (deps: Deps) => new Date(deps.now()).toISOString();

export const retryKey = (context: ToolContext): string | null => (context.operationId === null ? null : `operation:${context.operationId}`);

export const askOf = (context: ToolContext): { ask?: string } => (context.operationId === null ? {} : { ask: `operation:${context.operationId}` });

export type Unanswered = { ok: false; reason: string; unknown: true };
export const unanswered = (error: unknown): Unanswered => ({ ok: false, reason: error instanceof Error ? error.message : String(error), unknown: true });

export function heldReservation(context: ToolContext): { id: string; item: string } | null {
  const held = context.reservation;
  return held?.status === 'reserved' ? { id: held.id, item: held.item } : null;
}

const settled = new WeakSet<ToolContext>();

export function charge(context: ToolContext, key: string, usage: Omit<UsageRecord, 'key' | 'item'> & { item?: string }, where: { subAccountId?: string } = {}): void {
  const held = usage.reservationId === undefined ? heldReservation(context) : null;
  const item = usage.item ?? held?.item;
  if (item === undefined) throw new Error(`phone:${key} names no Wallet item`);
  const settles = held !== null && held.item === item && !settled.has(context);
  if (settles) settled.add(context);
  recordUsage(context.activity, { ...usage, key: `phone:${key}`, item, ...(settles ? { reservationId: held.id } : {}) }, where);
}

export function walletBlock(reason: string): string {
  return reason === 'daily_cap' || reason === 'monthly_cap' ? reason : 'wallet-empty';
}

export function releaseHeld(context: ToolContext, key: string): void {
  if (heldReservation(context) && !settled.has(context)) charge(context, key, { quantity: 0 });
}

export { monthItem, monthLine } from './prices.ts';

export const pricedBy = (deps: Pick<Deps, 'guidePrice'>) => (item: string): boolean => pricedAt(deps, item, 1) !== null;

export function offeredPrice(deps: Pick<Deps, 'guidePrice'>, offer: { type: NumberType; country: string; monthlyPriceMicros: number }): number {
  return deps.guidePrice ? deps.guidePrice(monthItem(offer.type, offer.country, pricedBy(deps)), 1) : offer.monthlyPriceMicros;
}

export async function keptPrice(deps: Pick<Deps, 'guidePrice' | 'pricing'>, accountId: string, offer: { type: NumberType; country: string; monthlyPriceMicros: number }): Promise<number> {
  const [priced = null] = await pricedFor(deps, accountId, [{ item: monthItem(offer.type, offer.country, pricedBy(deps)), units: 1 }]);
  if (priced !== null) return priced;
  try {
    return offeredPrice(deps, offer);
  } catch {
    return offer.monthlyPriceMicros;
  }
}

export async function shownPrice(deps: Pick<Deps, 'guidePrice' | 'pricing'>, place: { accountId: string; subAccountId: string | null }, offer: { type: NumberType; country: string; monthlyPriceMicros: number }): Promise<Money | null> {
  if (deps.pricing === undefined) return money(offeredPrice(deps, offer));
  const item = monthItem(offer.type, offer.country, pricedBy(deps));
  const priced = await deps.pricing.cost({ accountId: place.accountId, subAccountId: place.subAccountId, item, quantity: 1 });
  return (await shownTo(deps, place, [{ item, units: 1 }], [priced.theirs ?? priced.ours]))[0] ?? null;
}

export const monthOf = (deps: Deps) => new Date(deps.now()).toISOString().slice(0, 7);

export function here(context: ToolContext): { db: ClientBase; place: Place; where: Where } {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  return { db, place, where: whereOf(place) };
}

export function accountWhere(context: ToolContext): Where {
  return { accountId: context.tenant.accountId, subAccountId: null };
}

export async function subAccountsRead(context: ToolContext): Promise<Map<string, string>> {
  const { rows } = await dbOf(context).query<{ id: string; name: string }>('SELECT id, name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL ORDER BY id', [context.tenant.accountId]);
  const ids = rows.map((row) => row.id);
  const sight = context.visibilityAcross ? await context.visibilityAcross(ids) : new Map<string, RecordVisibility>();
  if (!context.visibilityAcross) for (const id of ids) sight.set(id, await context.visibilityIn(id));
  const out = new Map<string, string>();
  for (const row of rows) {
    const seen = sight.get(row.id);
    if (seen !== undefined && !seesNothing(seen)) out.set(row.id, row.name);
  }
  return out;
}

export const userOf = (context: ToolContext): string | null => actingUser(context.tenant);

export function isAgent(context: ToolContext): boolean {
  const kind = context.tenant.principal.kind;
  return notByAPerson(context) || kind === 'live-ai-agent' || kind === 'workflow';
}

export async function callTool(context: ToolContext, name: string, input: unknown, key?: string): Promise<CallResult> {
  return context.tools.call(name, input, key === undefined ? {} : { key });
}

export async function mustCall<T>(context: ToolContext, name: string, input: unknown, key?: string): Promise<T> {
  const result = await callTool(context, name, input, key);
  if (!result.ok) throw new ToolError(result.error);
  return result.data as T;
}

export const missingTool = (result: CallResult) => !result.ok && result.error.code === 'unknown_tool';

export interface ContactInfo {
  id: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  phones?: { value: string }[];
  timeZone?: string | null;
}

export async function contactOf(context: ToolContext, id: string): Promise<ContactInfo> {
  const result = await callTool(context, 'contacts.get', { id });
  if (result.ok) return result.data as ContactInfo;
  if (result.error.code === 'not_found') throw notFound();
  throw new ToolError(result.error);
}

export const ADDRESSES = 'contacts.addresses.get';

export async function phoneToReach(context: ToolContext, id: string): Promise<string | null> {
  const result = await callTool(context, ADDRESSES, { id });
  if (result.ok) return (result.data as { phone: string | null }).phone;
  if (result.error.code === 'not_found') throw notFound();
  throw new ToolError(result.error);
}

async function seesContact(context: ToolContext, id: string): Promise<boolean> {
  const result = await callTool(context, 'contacts.get', { id });
  return result.ok;
}

export async function seesCall(context: ToolContext, call: { contactId: string | null; userId: string | null; answeredBy: string | null }): Promise<boolean> {
  if (call.contactId !== null) return seesContact(context, call.contactId);
  const ownerIds = [call.userId, call.answeredBy].filter((id): id is string => id !== null);
  return isRecordVisible(context.visibility, { ownerIds, followerIds: [] });
}

export async function contactSeenBy(context: ToolContext, db: ClientBase, place: Place, userId: string, contactId: string, tool: string): Promise<RecordVisibility | null> {
  const reader = await readerAs(context, { kind: 'user', id: userId }, tool);
  if (reader === null) return null;
  const found = (await findRecords(db, place, [contactId])).get(contactId);
  if (!found || found.deletedAt !== null) return null;
  return (await seesRecord(reader, place, found)) ? reader.visibility : null;
}

export async function contactNamed(db: ClientBase, place: Place, contactId: string, visibility: RecordVisibility): Promise<string | null> {
  const named = (await recordNames(db, place.subAccountId, [contactId], visibility)).get(contactId);
  return named === undefined || named === '' || named === `this ${kindSpec('contact').word}` ? null : named;
}

export async function callSeenBy(context: ToolContext, db: ClientBase, place: Place, userId: string, call: { contactId: string | null; userId: string | null; answeredBy: string | null }): Promise<RecordVisibility | null> {
  const reader = await readerAs(context, { kind: 'user', id: userId }, 'calls.list');
  if (reader === null) return null;
  if (call.contactId !== null) return (await contactSeenBy(context, db, place, userId, call.contactId, 'contacts.get')) === null ? null : reader.visibility;
  const ownerIds = [call.userId, call.answeredBy].filter((id): id is string => id !== null);
  return isRecordVisible(reader.visibility, { ownerIds, followerIds: [] }) ? reader.visibility : null;
}

export const HOLDERS = 'contacts.holders.find';

export async function holderOfNumber(context: ToolContext, phone: string): Promise<string | null> {
  const result = await callTool(context, HOLDERS, { phone });
  if (!result.ok) return null;
  const id = (result.data as { contactId?: unknown }).contactId;
  return typeof id === 'string' ? id : null;
}

export async function contactWithPhone(context: ToolContext, phone: string): Promise<{ id: string | null; nobody: boolean }> {
  const result = await callTool(context, 'contacts.list', { filter: { field: 'phone', op: 'is', value: phone }, limit: 2 });
  if (!result.ok) return { id: null, nobody: false };
  const found = (result.data as { contacts?: { id: string }[] }).contacts ?? [];
  return { id: found.length === 1 ? (found[0]?.id ?? null) : null, nobody: found.length === 0 };
}

export async function senderContact(context: ToolContext, phone: string): Promise<string | null> {
  const result = await callTool(context, 'conversations.senders.find', { phone });
  if (!result.ok) return null;
  const id = (result.data as { contactId?: unknown }).contactId;
  return typeof id === 'string' ? id : null;
}

export async function consentFor(
  context: ToolContext,
  input: { contactId: string | null; phone: string; purpose: string },
): Promise<{ allowed: boolean; refusal: string | null; message: string }> {
  const result = await callTool(context, 'consent.check', {
    ...(input.contactId === null ? {} : { contactId: input.contactId }),
    destination: { phone: input.phone },
    channel: 'call',
    purpose: input.purpose,
  });
  if (!result.ok) return { allowed: false, refusal: null, message: `The consent check could not run (${result.error.message}), and nothing is dialled without it.` };
  const decision = result.data as { allowed?: boolean; refusal?: string | null; message?: string };
  return { allowed: decision.allowed === true, refusal: decision.refusal ?? null, message: decision.message ?? '' };
}

export async function sendingBusinessOf(context: ToolContext, place: Place): Promise<SendingBusinessDetails | null> {
  const result = await callTool(context, 'sending-businesses.list', {});
  if (!result.ok) return null;
  const data = result.data as { sendingBusinesses?: (Partial<SendingBusinessDetails> & { id: string; name: string; subAccountIds?: string[] })[] };
  const found = (data.sendingBusinesses ?? []).find((b) => b.subAccountIds?.includes(place.subAccountId)) ?? data.sendingBusinesses?.[0];
  return found ? { id: found.id, name: found.name, taxId: found.taxId ?? null, companyNumber: found.companyNumber ?? null, country: found.country ?? null, postalAddress: found.postalAddress ?? null } : null;
}

export interface SendingBusinessDetails {
  id: string;
  name: string;
  taxId: string | null;
  companyNumber: string | null;
  country: string | null;
  postalAddress: { lines: string[]; city: string; region: string | null; postalCode: string | null; country: string } | null;
}

export function event(context: ToolContext, type: string, data: unknown, recordId?: string): void {
  context.activity.event({ type, schemaVersion: 1, data: json(data), ...(recordId === undefined ? {} : { recordId, recordKind: type.split('.')[1] ?? 'phone' }) });
}

export function given<T extends object>(partial: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(partial).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export function e164(value: string, country: string = DEFAULT_PHONE_COUNTRY): string | null {
  return normalisePhone(value, country);
}

export async function numberAt(db: ClientBase, place: Place, path: string, value: string): Promise<string> {
  const found = dialablePhone(value, await phoneCountry(db, place));
  if (found === null) throw invalid(path, `${value} is not a valid phone number to call. A number in another country needs its country code, such as +44 7700 900123.`);
  return found;
}

export const dialable = (phone: string): boolean => dialablePhone(phone) === phone;

export async function holdOutsideLeg(context: ToolContext, number: string): Promise<void> {
  await holdOutsideSendLimit(context, { to: [number] });
  const holder = await holderOfNumber(context, number);
  const decision = await consentFor(context, { contactId: holder, phone: number, purpose: 'marketing' });
  if (!decision.allowed) throw new ToolError({ code: 'forbidden', message: decision.message || 'The consent check did not allow a call to this number, so it was not dialled.' });
}
