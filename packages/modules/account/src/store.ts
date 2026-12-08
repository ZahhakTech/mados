// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { forbidden, holdsOwnerRole, invalid, json, kept, notFound, one, roleOf, rows, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, actingUserOf, type RoleAction, type TenantContext, type ToolContext } from '@mados/tools';
import { allows } from '@mados/roles';
import type { ClientBase } from 'pg';
import type { ClientOut, LockableSetting } from './shapes.ts';
import { databaseNow } from '@mados/db';
import { limitsOf, type OwnLimits } from './limits.ts';

export const CLIENT_KIND = 'client';
export const ACCOUNT_KIND = 'account';

export const DAY_MS = 86_400_000;
export const PURGE_DAYS = 30;

export interface FeatureSetting {
  on: boolean;
  setBy: 'account' | 'sub-account';
}

export interface ClientContact {
  phone: string | null;
  website: string | null;
  email: string | null;
  name: string | null;
}

export const NO_CONTACT: ClientContact = { phone: null, website: null, email: null, name: null };

export function contactOf(stored: Partial<ClientContact> | null | undefined): ClientContact {
  return { phone: stored?.phone ?? null, website: stored?.website ?? null, email: stored?.email ?? null, name: stored?.name ?? null };
}

export interface ClientState {
  name: string;
  brandId: string;
  timeZone: string;
  country: string | null;
  currency: string;
  address: Record<string, unknown> | null;
  contact: ClientContact;
  limits: OwnLimits;
  logoFileId: string | null;
  clientPlanId: string | null;
  tags: string[];
  locked: LockableSetting[];
  features: Record<string, FeatureSetting>;
  pausedAt: string | null;
  deletedAt: string | null;
}

export interface ClientRow extends ClientState {
  operatingBusiness?: true;
  id: string;
  version: number;
  createdAt: Date;
  stored: boolean;
}

interface DbRow {
  operating_business: boolean;
  id: string;
  name: string;
  brand_id: string;
  created_at: Date;
  time_zone: string | null;
  country: string | null;
  currency: string | null;
  address: Record<string, unknown> | null;
  contact: Partial<ClientContact> | null;
  users_limit: number | null;
  contacts_limit: number | null;
  logo_file_id: string | null;
  tags: string[] | null;
  locked: LockableSetting[] | null;
  features: Record<string, FeatureSetting> | null;
  paused_at: Date | null;
  deleted_at: Date | null;
  version: string | null;
  client_plan_id: string | null;
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

const operatingBusiness = `s.id = (SELECT a.operating_business_id FROM accounts a WHERE a.id = (SELECT tenancy.account_id())) AS operating_business`;
const CLIENT_BY_ID = `SELECT ${operatingBusiness}, s.id, s.name, s.brand_id, s.created_at, c.time_zone, c.country, c.currency, c.address, c.contact, c.users_limit, c.contacts_limit, c.logo_file_id, c.tags,
       c.locked, c.features, c.paused_at, coalesce(c.deleted_at, s.deleted_at) AS deleted_at, c.version::text AS version, p.client_plan_id
  FROM sub_accounts s LEFT JOIN client_settings c ON c.sub_account_id = s.id AND c.account_id = s.account_id
  LEFT JOIN (SELECT client_plan_id FROM plan_subscriptions
              WHERE account_id = tenancy.account_id() AND sub_account_id = $1 AND status <> 'ended'
              ORDER BY created_at DESC LIMIT 1) p ON true
 WHERE s.account_id = tenancy.account_id() AND s.id = $1 AND s.purged_at IS NULL`;

export function toClient(r: DbRow): ClientRow {
  return {
    id: r.id,
    ...(r.operating_business ? { operatingBusiness: true as const } : {}),
    name: r.name,
    brandId: r.brand_id,
    createdAt: r.created_at,
    timeZone: r.time_zone ?? 'UTC',
    country: r.country,
    currency: r.currency ?? 'USD',
    address: r.address,
    contact: contactOf(r.contact),
    limits: { users: r.users_limit, contacts: r.contacts_limit },
    logoFileId: r.logo_file_id,
    clientPlanId: r.client_plan_id,
    tags: r.tags ?? [],
    locked: r.locked ?? [],
    features: r.features ?? {},
    pausedAt: iso(r.paused_at),
    deletedAt: iso(r.deleted_at),
    version: r.version === null ? 0 : Number(r.version),
    stored: r.version !== null,
  };
}

export async function findClients(db: ClientBase, ids: readonly string[]): Promise<Map<string, ClientRow>> {
  return new Map((await allClients(db, 'id', ids)).map((c) => [c.id, c]));
}

export async function allClients(db: ClientBase, order: 'name' | 'id', ids?: readonly string[]): Promise<ClientRow[]> {
  const only = ids === undefined ? '' : ' AND s.id = ANY ($1::uuid[])';
  const args = ids === undefined ? [] : [[...new Set(ids)]];
  const subs = await rows<Pick<DbRow, 'id' | 'name' | 'brand_id' | 'created_at' | 'operating_business'>>(
    db,
    `SELECT ${operatingBusiness}, s.id, s.name, s.brand_id, s.created_at FROM sub_accounts s WHERE s.account_id = (SELECT tenancy.account_id())${only} ORDER BY ${order === 'name' ? 'lower(s.name), ' : ''}s.id`,
    args,
  );
  if (subs.length === 0) return [];
  const settings = new Map(
    (
      await rows<Omit<DbRow, 'operating_business' | 'name' | 'brand_id' | 'created_at' | 'client_plan_id'> & { id: string }>(
        db,
        `SELECT c.sub_account_id AS id, c.time_zone, c.country, c.currency, c.address, c.contact, c.users_limit, c.contacts_limit, c.logo_file_id, c.tags, c.locked, c.features, c.paused_at, c.deleted_at,
                c.version::text AS version
           FROM client_settings c WHERE c.account_id = (SELECT tenancy.account_id())${only.replace('s.id', 'c.sub_account_id')}`,
        args,
      )
    ).map((r) => [r.id, r]),
  );
  const plans = new Map(
    (
      await rows<{ id: string; client_plan_id: string }>(
        db,
        `SELECT DISTINCT ON (p.sub_account_id) p.sub_account_id AS id, p.client_plan_id FROM plan_subscriptions p
          WHERE p.account_id = (SELECT tenancy.account_id()) AND p.status <> 'ended'${only.replace('s.id', 'p.sub_account_id')}
          ORDER BY p.sub_account_id, p.created_at DESC`,
        args,
      )
    ).map((r) => [r.id, r.client_plan_id]),
  );
  return subs.map((s) => {
    const c = settings.get(s.id);
    return toClient({
      ...s,
      time_zone: c?.time_zone ?? null,
      country: c?.country ?? null,
      currency: c?.currency ?? null,
      address: c?.address ?? null,
      contact: c?.contact ?? null,
      users_limit: c?.users_limit ?? null,
      contacts_limit: c?.contacts_limit ?? null,
      logo_file_id: c?.logo_file_id ?? null,
      tags: c?.tags ?? null,
      locked: c?.locked ?? null,
      features: c?.features ?? null,
      paused_at: c?.paused_at ?? null,
      deleted_at: c?.deleted_at ?? null,
      version: c?.version ?? null,
      client_plan_id: plans.get(s.id) ?? null,
    });
  });
}

export async function loadClient(db: ClientBase, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<ClientRow> {
  if (options.lock) {
    const exists = await one(db, 'SELECT 1 FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    if (!exists) throw notFound();
    await db.query('INSERT INTO client_settings (sub_account_id, account_id) VALUES ($1, tenancy.account_id()) ON CONFLICT DO NOTHING', [id]);
    await db.query('SELECT 1 FROM client_settings WHERE sub_account_id = $1 AND account_id = tenancy.account_id() FOR UPDATE', [id]);
  }
  const found = await one<DbRow>(db, CLIENT_BY_ID, [id]);
  if (!found) throw notFound();
  const client = toClient(found);
  if (client.deletedAt !== null && !options.trash) throw notFound();
  return client;
}

export function stateOf(c: ClientState): ClientState {
  return {
    name: c.name,
    brandId: c.brandId,
    timeZone: c.timeZone,
    country: c.country,
    currency: c.currency,
    address: c.address,
    contact: contactOf(c.contact),
    limits: limitsOf(c.limits),
    logoFileId: c.logoFileId,
    clientPlanId: c.clientPlanId,
    tags: [...c.tags],
    locked: [...c.locked].sort(),
    features: { ...c.features },
    pausedAt: c.pausedAt,
    deletedAt: c.deletedAt,
  };
}

export function clientOut(c: ClientRow): ClientOut {
  return {
    id: c.id,
    name: c.name,
    brandId: c.brandId,
    timeZone: c.timeZone,
    country: c.country,
    currency: c.currency,
    clientPlanId: c.clientPlanId,
    tags: c.tags,
    pausedAt: c.pausedAt,
    deletedAt: c.deletedAt,
    createdAt: c.createdAt.toISOString(),
  };
}

export async function writeClient(db: ClientBase, id: string, s: ClientState): Promise<number> {
  await db.query('UPDATE sub_accounts SET name = $2 WHERE account_id = tenancy.account_id() AND id = $1 AND name IS DISTINCT FROM $2', [id, s.name]);
  await db.query('SELECT account_set_client_brand($1, $2)', [id, s.brandId]);
  await db.query('SELECT account_set_client_locked($1, $2::text[])', [id, s.locked]);
  await db.query('SELECT account_set_client_features($1, $2::jsonb)', [id, JSON.stringify(s.features)]);
  const limits = limitsOf(s.limits);
  await db.query('SELECT account_set_client_limits($1, $2::integer, $3::integer)', [id, limits.users, limits.contacts]);
  await db.query('SELECT account_set_paused($1, $2)', [id, s.pausedAt !== null]);
  await db.query('SELECT account_trash_sub_account($1, $2)', [id, s.deletedAt !== null]);
  const row = await one<{ version: string }>(
    db,
    `UPDATE client_settings SET time_zone = $2, country = $3, currency = $4, address = $5, logo_file_id = $6, tags = $7,
            paused_at = $8, contact = $9, version = version + 1
      WHERE sub_account_id = $1 AND account_id = tenancy.account_id() RETURNING version::text AS version`,
    [id, s.timeZone, s.country, s.currency, s.address === null ? null : JSON.stringify(s.address), s.logoFileId, s.tags, s.pausedAt, JSON.stringify(contactOf(s.contact))],
  );
  if (!row) throw notFound();
  return Number(row.version);
}

export function logClient(context: ToolContext, id: string, before: { state: ClientState; version: number } | null, after: { state: ClientState | null; version: number }, inScope = true): void {
  context.activity.change({
    recordKind: CLIENT_KIND,
    recordId: id,
    subAccountId: inScope && context.tenant.subAccountId === null ? id : context.tenant.subAccountId === id ? id : null,
    before: before ? json(before.state) : null,
    after: after.state === null ? null : json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export const CLIENT_CREATED = 'clients.created';

export function raiseClientCreated(context: ToolContext, id: string): void {
  context.activity.event({ type: CLIENT_CREATED, schemaVersion: 1, subAccountId: id, recordKind: CLIENT_KIND, recordId: id, data: { subAccountId: id } });
}

export const CLIENT_ZONE_CHANGED = 'clients.time-zone.changed';

export function raiseZoneChanged(context: ToolContext, id: string, before: string | undefined, after: string | undefined): void {
  if (before === after) return;
  context.activity.event({ type: CLIENT_ZONE_CHANGED, schemaVersion: 1, subAccountId: id, recordKind: CLIENT_KIND, recordId: id, data: { subAccountId: id } });
}

const ordered = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(ordered) : value !== null && typeof value === 'object' && !(value instanceof Date) ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => [k, ordered(v)])) : value;

export const same = (a: unknown, b: unknown) => JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));

export async function changeClient(context: ToolContext, db: ClientBase, id: string, change: (before: ClientRow) => ClientState, options: { trash?: boolean } = {}): Promise<ClientRow> {
  const before = await loadClient(db, id, { lock: true, ...(options.trash ? { trash: true } : {}) });
  const next = change(before);
  if (before.operatingBusiness && (next.pausedAt || next.deletedAt)) throw invalid('id', 'The agency’s own business stays active with its Account.');
  if (same(stateOf(before), stateOf(next))) return kept(context, before);
  const version = await writeClient(db, id, next);
  logClient(context, id, { state: stateOf(before), version: before.version }, { state: stateOf(next), version });
  raiseZoneChanged(context, id, before.timeZone, next.timeZone);
  return { ...before, ...next, version };
}

export const BOOKINGS_CHECK = 'calendars.bookings.clashes.check';

export const BOOKINGS_FREED = 'calendars.bookings.clashes.recheck-elsewhere';

const wasInTrash = (state: unknown): boolean => state !== null && typeof state === 'object' && typeof (state as { deletedAt?: unknown }).deletedAt === 'string';

export const BILLING_ROOM = 'billing.room.check';

export const MONEY_HELD = ['payments.money-held.get', 'calendars.money-held.get', 'memberships.money-held.get', 'opportunities.money-held.get'] as const;
export const WALLET_READ = 'wallet.get';

export async function requireNothingPriced(context: ToolContext, id: string, currency: string, path: string): Promise<void> {
  const place = context.tenant.subAccountId === id ? {} : { subAccountId: id };
  for (const tool of MONEY_HELD) {
    const held = await context.tools.call(tool, {}, place);
    if (!held.ok) {
      if (held.error.code === 'unknown_tool') continue;
      throw new ToolError(held.error);
    }
    if ((held.data as { held: boolean }).held) throw invalid(path, `This business already has prices, invoices or payments in ${currency}, so its currency stays ${currency}.`);
  }
  const wallet = await context.tools.call(WALLET_READ, {}, place);
  if (!wallet.ok) {
    if (wallet.error.code === 'unknown_tool') return;
    throw new ToolError(wallet.error);
  }
  if ((wallet.data as { subAccountWallet: unknown }).subAccountWallet !== null) throw invalid(path, `This business has its own Wallet in ${currency}, so its currency stays ${currency}.`);
}

export const clientUndoTarget: RecordUndoTarget = {
  account: { module: 'clients', action: 'edit' },
  includes: [BOOKINGS_CHECK, BOOKINGS_FREED, BILLING_ROOM, ...MONEY_HELD, WALLET_READ],
  async mayUndo(context, _place, id) {
    const live = await one<{ live: boolean }>(context.db as ClientBase, 'SELECT tenancy.sub_account_live(tenancy.account_id(), $1::uuid) AS live', [id]);
    if (live?.live === true) await context.tools.call(BOOKINGS_FREED, {}, { subAccountId: id, key: `bookings-freed:${id}` });
  },
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM client_settings WHERE sub_account_id = $1 AND account_id = tenancy.account_id() FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state, _was, context) {
    const now = await loadClient(db, id, { lock: true, trash: true });
    const at = (await databaseNow(db)).toISOString();
    const next: ClientState = state === null ? { ...stateOf(now), deletedAt: now.deletedAt ?? at, pausedAt: now.pausedAt ?? at } : (state as ClientState);
    if (context && (now.pausedAt !== null || now.deletedAt !== null) && next.pausedAt === null && next.deletedAt === null) await requirePlanRoom(context, 'entryId');
    return { version: await writeClient(db, id, next) };
  },
  async describe(db, _place, id) {
    const found = await one<{ name: string }>(db, 'SELECT name FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [id]);
    return found ? `the Sub-account is named ${found.name}` : 'the Sub-account is gone';
  },
  async afterUndo(context, _place, items) {
    const db = context.db as ClientBase;
    for (const { recordId, was } of items) {
      const now = await one<{ brand_id: string; deleted_at: Date | null }>(db, 'SELECT brand_id, deleted_at FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [recordId]);
      if (!now || now.deleted_at !== null) continue;
      const after = await loadClient(db, recordId);
      raiseZoneChanged(context, recordId, (was as { timeZone?: string } | null)?.timeZone, after.timeZone);
      const wasCurrency = (was as { currency?: string } | null)?.currency;
      if (wasCurrency !== undefined && wasCurrency !== after.currency) await requireNothingPriced(context, recordId, wasCurrency, 'entryId');
      if (wasInTrash(was)) await context.tools.call(BOOKINGS_CHECK, { restored: true }, { subAccountId: recordId, key: `bookings-check:${recordId}` });
      if ((was as { brandId?: unknown } | null)?.brandId === now.brand_id) continue;
      await requireBrand(context, now.brand_id, 'entryId');
    }
  },
};

const NO_SUB_ACCOUNT = '00000000-0000-0000-0000-000000000000';

export function actingUser(tenant: TenantContext): string | null {
  return actingUserOf(tenant.principal);
}

export async function mayDo(context: ToolContext, db: ClientBase, module: string, action: RoleAction): Promise<boolean> {
  const userId = actingUser(context.tenant);
  if (userId === null) return false;
  const role = await roleOf(db, { subAccountId: context.tenant.subAccountId ?? NO_SUB_ACCOUNT, accountId: context.tenant.accountId }, userId);
  return role !== null && allows(role, module, action);
}

export async function isOwner(db: ClientBase, tenant: TenantContext): Promise<boolean> {
  return holdsOwnerRole(db, tenant);
}

export async function isSubAccountOwner(db: ClientBase, tenant: TenantContext): Promise<boolean> {
  return tenant.subAccountId !== null && holdsOwnerRole(db, tenant, tenant.subAccountId);
}

export async function requireRoomForSubAccount(context: ToolContext, path: string): Promise<void> {
  const db = context.db as ClientBase;
  const account = await one<{ kind: string }>(db, 'SELECT kind FROM accounts WHERE id = tenancy.account_id()');
  if (account?.kind === 'single-business') {
    const counts = await one<{ held: number }>(db, 'SELECT held FROM tenancy.sub_account_counts()');
    if ((counts?.held ?? 0) >= 1) {
      throw invalid(path, 'A single business holds one Sub-account. Switch the Account to an agency to add another.');
    }
  }
  await requirePlanRoom(context, path);
  if (account?.kind === 'agency' && (await one<{ reserved: boolean }>(db, 'SELECT account_free_client_reserved() AS reserved'))?.reserved) {
    throw invalid(path, 'Free includes the agency’s own business. Choose a paid Plan to add a client.');
  }
}

export async function requirePlanRoom(context: ToolContext, path: string): Promise<void> {
  const room = await context.tools.call(BILLING_ROOM, {});
  if (!room.ok) {
    if (room.error.code === 'not_found' || room.error.code === 'unknown_tool') return;
    throw new ToolError(room.error);
  }
  const answer = room.data as { ok: boolean; message: string | null };
  if (!answer.ok) throw invalid(path, answer.message ?? "The Account's Plan has no room for another Sub-account.");
}

export async function requireOwner(db: ClientBase, tenant: TenantContext, what: string): Promise<void> {
  if (!(await isOwner(db, tenant))) throw forbidden(`Only an Owner of the Account can ${what}, whatever their Role allows.`);
}

export async function attentionByClient(context: ToolContext): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (context.tenant.subAccountId !== null) return out;
  const listed = await context.tools.call('needs-attention.list', { wholeAccount: true });
  const items = listed.ok ? ((listed.data as { items?: { subAccountId: string | null }[] }).items ?? []) : [];
  for (const item of items) if (item.subAccountId !== null) out.set(item.subAccountId, (out.get(item.subAccountId) ?? 0) + 1);
  return out;
}

export function requireAccountScope(context: ToolContext, what = 'This is managed from the Account'): void {
  if (context.tenant.subAccountId !== null) throw forbidden(`${what}, not from a Sub-account; switch to the Account to do it.`);
}

export async function accountName(db: ClientBase): Promise<string> {
  return (await one<{ name: string }>(db, 'SELECT name FROM accounts WHERE id = tenancy.account_id()'))?.name ?? 'the Account';
}

export async function requireBrand(context: ToolContext, brandId: string, path: string): Promise<void> {
  const listed = await context.tools.call('brands.list', {});
  if (!listed.ok) throw new ToolError(listed.error);
  if (!(listed.data as { brands: { id: string }[] }).brands.some((b) => b.id === brandId)) throw invalid(path, 'That is not a Brand of this Account.');
}

export const PAYMENT_ACCOUNTS = 'payments.accounts.list';

export async function requireSellingCurrency(context: ToolContext, brandId: string, currency: string, path: string): Promise<void> {
  const listed = await context.tools.call('brands.list', {});
  if (!listed.ok) throw new ToolError(listed.error);
  const brand = (listed.data as { brands: { id: string; name: string; paymentAccountId: string | null }[] }).brands.find((b) => b.id === brandId);
  if (!brand || brand.paymentAccountId === null) return;
  const accounts = await context.tools.call(PAYMENT_ACCOUNTS, {});
  if (!accounts.ok) {
    if (accounts.error.code === 'not_found' || accounts.error.code === 'unknown_tool') return;
    throw new ToolError(accounts.error);
  }
  const account = (accounts.data as { accounts: { id: string; currencies?: string[] }[] }).accounts.find((a) => a.id === brand.paymentAccountId);
  if (!account?.currencies || account.currencies.includes(currency)) return;
  throw invalid(
    path,
    account.currencies.length === 0
      ? `${brand.name}'s Payment account takes no payments now, so nothing can be priced for it. Reconnect it, or choose another for the Brand.`
      : `${brand.name}'s Payment account takes ${account.currencies.join(', ')}, not ${currency}. Price it in one of those, or choose a Payment account for the Brand that takes ${currency}.`,
  );
}

export async function defaultBrand(db: ClientBase): Promise<string> {
  const found = await one<{ id: string }>(db, 'SELECT id FROM brands WHERE account_id = tenancy.account_id() ORDER BY is_default DESC, created_at LIMIT 1');
  if (!found) throw invalid('brandId', 'The Account has no Brand yet; add one first.');
  return found.id;
}

export async function lastStaffSignIns(db: ClientBase): Promise<Map<string, string>> {
  const found = await rows<{ id: string; at: Date }>(
    db,
    `SELECT r.sub_account_id AS id, max(u.signed_in_at) AS at FROM user_reach r
       JOIN users u ON u.account_id = r.account_id AND u.id = r.user_id
      WHERE r.account_id = (SELECT tenancy.account_id()) AND u.reach = 'chosen' AND u.signed_in_at IS NOT NULL
      GROUP BY r.sub_account_id`,
    [],
  );
  return new Map(found.map((r) => [r.id, r.at.toISOString()]));
}

export type BillingState = 'paused' | 'past-due' | 'awaiting-payment' | 'cancelling' | 'trialing' | 'active' | 'none';

export const BILLING_STATES: readonly BillingState[] = ['past-due', 'awaiting-payment', 'paused', 'cancelling', 'trialing', 'active', 'none'];

export interface ClientBilling {
  state: BillingState;
  clientPlanId: string | null;
  planName: string | null;
  nextChargeAt: string | null;
  nextCharge: { amountMicros: number; currency: string } | null;
}

export async function liveSubscriptions(db: ClientBase): Promise<Map<string, Omit<ClientBilling, 'state'> & { status: Exclude<BillingState, 'paused' | 'none'> }>> {
  const found = await rows<{ id: string; client_plan_id: string; name: string; status: Exclude<BillingState, 'paused' | 'none'>; price: { amountMicros: number; currency: string }; override_price: { amountMicros: number; currency: string } | null; current_period_end: Date | null; cancel_at: Date | null }>(
    db,
    `SELECT DISTINCT ON (p.sub_account_id) p.sub_account_id AS id, p.client_plan_id, cp.name, p.status, p.price, p.override_price, p.current_period_end, p.cancel_at
       FROM plan_subscriptions p JOIN client_plans cp ON cp.account_id = p.account_id AND cp.id = p.client_plan_id
      WHERE p.account_id = (SELECT tenancy.account_id()) AND p.status <> 'ended'
      ORDER BY p.sub_account_id, p.created_at DESC`,
    [],
  );
  return new Map(
    found.map((r) => {
      const renews = (r.status === 'active' || r.status === 'trialing') && r.cancel_at === null && r.current_period_end !== null;
      return [r.id, { status: r.status, clientPlanId: r.client_plan_id, planName: r.name, nextChargeAt: renews ? (r.current_period_end as Date).toISOString() : null, nextCharge: renews ? (r.override_price ?? r.price) : null }];
    }),
  );
}
