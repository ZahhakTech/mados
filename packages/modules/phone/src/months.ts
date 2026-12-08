// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DUE_EVENTS, DueEvent, dueEvents, scheduleEvent, stillDue, takeDue } from '@mados/engine';
import { format } from '@mados/shared/money';
import { EXAMPLE_ID, kept } from '@mados/record-core';
import { ToolError, walletTopUpPage, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { campaignMonthItem, campaignStatus, type CampaignStanding } from './campaigns.ts';
import { SETTINGS, callTool, charge, event, guideFee, here, missingTool, money, phoneTool, pricedBy, pricedWith, shownTo, type Deps, type Money } from './common.ts';
import { DISCONNECT_UNPAID, NUMBER, RECOVER_DAYS, gone, isWhatsApp, releaseAtCarrier, releaseNumber, type NumberData } from './numbers.ts';
import { monthItem, monthLine } from './prices.ts';
import { load, resetCarrierState, type BoughtBack, type Obj, type Where } from './store.ts';
import type { NumberType } from './schemas.ts';
import { deleteCampaign, withdrawCampaign, type CampaignData } from './tools/campaigns.ts';

export const MONTHS_TOOL = 'phone.months.charge';
export const MONTH_EVENT = 'phone.month-due';
export const ARREARS_TOOL = 'phone.arrears.check';
export const ARREARS_EVENT = 'phone.arrears-due';
export const boughtKey = (id: string, at: string): string => `number-month:${id}:bought:${at}`;
export const movedKey = (id: string, version: number): string => `number-month:${id}:moved:v${version}`;
export const monthKey = (id: string): string => `phone.month:${id}`;
export const transferKey = (id: string, version: number): string => `phone.transfer:${id}:v${version}`;
export const arrearsKey = (id: string): string => `phone.arrears:${id}`;
export const ARREARS_WARN_MS = 30 * 86_400_000;
export const ARREARS_NOTICE_MS = 7 * 86_400_000;
const CHECK_EVERY_MS = 86_400_000;
const CHECK_AFTER_MS = 3_600_000;
export const ARREARS_READ = 'wallet.arrears.get';
const CAMPAIGN = 'campaign';
const Time = z.string().refine((at) => Number.isFinite(Date.parse(at)), 'a time');

export const MonthData = z.object({
  kind: z.enum(['number', 'campaign']),
  id: z.uuid(),
  item: z.string().min(1),
  from: Time,
  n: z.number().int().min(0),
  phase: z.enum(['fund', 'charge']).optional(),
  key: z.string().min(1).max(200).optional(),
});
export type MonthData = z.output<typeof MonthData>;

const WalletKind = z.enum(['account', 'sub-account']);
type WalletKind = z.output<typeof WalletKind>;

export const ArrearsData = z.object({
  id: z.uuid(),
  kind: z.literal('campaign').optional(),
  wallet: WalletKind.optional(),
  since: Time.optional(),
  releaseAt: Time.optional(),
});
export type ArrearsData = z.output<typeof ArrearsData>;

interface CampaignLike extends CampaignStanding {
  brandId: string;
  useCase: string;
  approvedAt?: string;
}

const daysIn = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

export function monthStart(from: string, n: number): Date {
  const at = new Date(from);
  if (n === 0) return at;
  let day = at.getUTCDate();
  for (let k = 1; k <= n && day > 28; k++) day = Math.min(day, daysIn(at.getUTCFullYear(), at.getUTCMonth() + k));
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + n, day, at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds(), at.getUTCMilliseconds()));
}

export function nextMonth(from: string, now: number): number {
  const at = new Date(from);
  const t = new Date(now);
  let n = Math.max(1, (t.getUTCFullYear() - at.getUTCFullYear()) * 12 + t.getUTCMonth() - at.getUTCMonth());
  while (n > 1 && monthStart(from, n - 1).getTime() > now) n--;
  while (monthStart(from, n).getTime() <= now) n++;
  return n;
}

export function numberBilled(n: Obj<NumberData> | null): boolean {
  return n !== null && n.deletedAt === null && n.data.status === 'active' && (n.data.source === 'bought' || n.data.source === 'ported') && !isWhatsApp(n.data);
}

function campaignBilled(c: Obj<CampaignLike> | null): boolean {
  const status = c === null ? null : campaignStatus(c.data);
  return c !== null && c.deletedAt === null && (status === 'approved' || status === 'suspended');
}

const iso = (at: number | Date): string => new Date(at).toISOString();
const utcDay = (at: Date): number => Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());

async function campaignItem(db: ClientBase, where: Where, c: Obj<CampaignLike>): Promise<string> {
  const brand = await load<{ type?: string }>(db, where, 'brand', c.data.brandId);
  return campaignMonthItem(brand?.data.type ?? 'standard', c.data.useCase);
}

export const FUND_AHEAD_MS = 3 * 86_400_000;

export const fundAt = (start: Date): number => utcDay(start) - FUND_AHEAD_MS;

export async function planMonth(context: Pick<ToolContext, 'now'>, db: ClientBase, data: MonthData): Promise<void> {
  const start = monthStart(data.from, data.n);
  const fund = data.phase === undefined && data.n > 0 && fundAt(start) > context.now();
  const month: MonthData = { kind: data.kind, id: data.id, item: data.item, from: data.from, n: data.n };
  await scheduleEvent(db, {
    key: monthKey(data.id),
    type: MONTH_EVENT,
    recordKind: data.kind === 'number' ? NUMBER : CAMPAIGN,
    recordId: data.id,
    data: { ...month, phase: fund ? 'fund' : 'charge' },
    at: fund ? new Date(fundAt(start)) : start,
    now: context.now(),
    tool: MONTHS_TOOL,
  });
}

export async function planTransfer(context: Pick<ToolContext, 'now'>, db: ClientBase, n: { id: string; item: string }, at: string, version: number): Promise<void> {
  const month: MonthData = { kind: 'number', id: n.id, item: n.item, from: at, n: 0, key: movedKey(n.id, version) };
  await scheduleEvent(db, { key: transferKey(n.id, version), type: MONTH_EVENT, recordKind: NUMBER, recordId: n.id, data: { ...month, phase: 'charge' }, at: new Date(at), now: context.now(), tool: MONTHS_TOOL });
  await planMonth(context, db, { kind: 'number', id: n.id, item: n.item, from: at, n: 1 });
}

export const transferOf = (n: Obj<NumberData>): { id: string; item: string } | null => (numberBilled(n) ? { id: n.id, item: monthItem(n.data.type, n.data.country) } : null);

async function planArrears(context: Pick<ToolContext, 'now'>, db: ClientBase, data: ArrearsData, at: number): Promise<void> {
  await scheduleEvent(db, { key: arrearsKey(data.id), type: ARREARS_EVENT, recordKind: NUMBER, recordId: data.id, data, at: new Date(at), now: context.now(), tool: ARREARS_TOOL });
}

export async function numberMonths(context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>): Promise<void> {
  const was = before as Obj<NumberData> | null;
  const now = after as Obj<NumberData>;
  if (!numberBilled(now) || numberBilled(was)) return;
  const charged = now.data.monthsFrom !== undefined && now.data.monthsFrom !== was?.data.monthsFrom;
  await planMonth(context, db, { kind: 'number', id: now.id, item: monthItem(now.data.type, now.data.country), from: now.data.monthsFrom ?? iso(context.now()), n: charged ? 1 : 0 });
}

export async function campaignMonths(context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>): Promise<void> {
  const was = before as Obj<CampaignLike> | null;
  const now = after as Obj<CampaignLike>;
  if (!campaignBilled(now) || campaignBilled(was)) return;
  const where = { accountId: now.accountId, subAccountId: now.subAccountId };
  await planMonth(context, db, { kind: 'campaign', id: now.id, item: await campaignItem(db, where, now), from: now.data.approvedAt ?? iso(context.now()), n: 0 });
}

const undoHolds = new WeakMap<object, Map<string, { id: string; item: string }>>();
const itemOf = (data: Record<string, unknown>, priced?: (item: string) => boolean): string => monthItem(data['type'] as NumberType, typeof data['country'] === 'string' ? data['country'] : null, priced);

const undoMoves = new WeakMap<object, Map<string, string>>();

export const boughtBackWith = (tenantDb: Pick<Deps['db'], 'withTenantClient'>, priced: (item: string) => boolean): BoughtBack => ({
  moveBack(context, id, data, subAccountId, version) {
    const at = iso(context.now());
    undoMoves.set(context.activity, (undoMoves.get(context.activity) ?? new Map<string, string>()).set(id, at));
    return () =>
      tenantDb.withTenantClient({ accountId: context.tenant.accountId, subAccountId, principal: DUE_EVENTS, permissionVersion: 1 }, (tx) =>
        planTransfer(context, tx, { id, item: itemOf(data) }, at, version),
      );
  },
  movedBack(context, id, data) {
    const at = undoMoves.get(context.activity)?.get(id);
    return at === undefined ? data : { ...data, monthsFrom: at };
  },
  async hold(context, id, data, subAccountId) {
    const got = await context.reserve({ item: itemOf(data, priced), units: 1, ...(subAccountId === null ? {} : { subAccountId }) });
    if (got?.status === 'refused') {
      throw new ToolError({ code: 'quota_exceeded', message: `Putting ${typeof data['name'] === 'string' ? data['name'] : 'the number'} back buys it from the carrier again with a month charged at once, and ${got.message}` });
    }
    if (got) undoHolds.set(context.activity, (undoHolds.get(context.activity) ?? new Map<string, { id: string; item: string }>()).set(id, { id: got.id, item: got.item }));
  },
  async repurchased(context, db, id, data, subAccountId) {
    const item = itemOf(data, priced);
    const monthsFrom = iso(context.now());
    const held = undoHolds.get(context.activity)?.get(id) ?? (await context.reserve({ item, units: 1, ...(subAccountId === null ? {} : { subAccountId }) }));
    const reservationId = held && 'id' in held ? held.id : undefined;
    charge(
      context,
      boughtKey(id, monthsFrom),
      { item, quantity: 1, ...(typeof data['country'] === 'string' ? { serviceLocation: data['country'] } : {}), ...(reservationId === undefined ? {} : { reservationId }) },
      subAccountId === null ? {} : { subAccountId },
    );
    await planMonth(context, db, { kind: 'number', id, item, from: monthsFrom, n: 1 });
    const back: Record<string, unknown> = resetCarrierState({ ...data, monthsFrom });
    delete back['releasedFor'];
    return back;
  },
});

const SHORT = new Set(['wallet_empty', 'client_wallet_empty', 'account_paused']);

export const feeOwedKey = (kind: 'number' | 'campaign', id: string): string => `phone-fee-owed:${kind === 'number' ? 'phone-number' : 'a2p-campaign'}:${id}`;
export const feeReleasedKey = (id: string): string => `phone-fee-released:phone-number:${id}`;

async function ownersOf(db: ClientBase): Promise<string[]> {
  const { rows } = await db.query<{ user_id: string }>("SELECT user_id::text FROM account_user_roles WHERE account_id = tenancy.account_id() AND built_in = 'owner' ORDER BY user_id");
  return rows.map((r) => r.user_id);
}

async function billingFirst(db: ClientBase): Promise<string> {
  const { rows } = await db.query<{ why: string | null }>('SELECT suspended_for::text AS why FROM accounts WHERE id = tenancy.account_id()');
  const why = rows[0]?.why ?? null;
  if (why === 'unpaid') return 'The Account is suspended until its open invoice is paid: pay it in billing first. ';
  if (why === 'ended') return "The Account's Plan has ended: start a Plan in billing first. ";
  return '';
}

async function live(db: ClientBase, subAccountId: string): Promise<boolean> {
  const { rows } = await db.query<{ live: boolean }>('SELECT tenancy.sub_account_live(tenancy.account_id(), $1::uuid) AS live', [subAccountId]);
  return rows[0]?.live === true;
}

async function arrearsOf(context: ToolContext): Promise<{ wallet: WalletKind; since: string; owed?: { amountMicros: number; currency: string } }[]> {
  const got = await callTool(context, ARREARS_READ, {});
  if (!got.ok) {
    if (missingTool(got)) return [];
    throw new ToolError(got.error);
  }
  return (got.data as { arrears: { wallet: WalletKind; since: string; owed?: { amountMicros: number; currency: string } }[] }).arrears;
}

const topUpBy = (owed: { amountMicros: number; currency: string } | undefined): string => (owed === undefined || owed.amountMicros <= 0 ? 'in full' : `by at least ${format(owed.amountMicros, owed.currency)}`);

function walletOf(wallet: WalletKind, where: Where) {
  const sub = wallet === 'sub-account';
  return {
    name: sub ? 'the Sub-account Wallet' : "the Account's Wallet",
    funding: {
      fix: { label: 'Top up the Wallet', tool: sub ? 'wallet.client-topups.create' : 'wallet.topups.create', input: {}, url: walletTopUpPage(sub ? where.subAccountId : null) },
      right: { module: 'billing', action: 'create' as const },
      ...(sub ? {} : { forAccount: true }),
    },
  };
}

type Due = { what: 'charge'; item: string; name: string; usageKey: string; serviceLocation: string | null } | { what: 'pause' } | { what: 'stop' };

async function dueOf(db: ClientBase, where: Where, d: MonthData, start: Date, now: number, priced: (item: string) => boolean): Promise<Due> {
  if (d.kind === 'number') {
    const n = await load<NumberData>(db, where, NUMBER, d.id, { trash: true });
    if (d.key !== undefined) return { what: 'charge', item: monthLine(d.item, priced), name: n?.data.name ?? 'the number moved here', usageKey: d.key, serviceLocation: n?.data.country ?? null };
    if (n === null) return { what: 'stop' };
    const charged: Due = { what: 'charge', item: monthItem(n.data.type, n.data.country, priced), name: n.data.name, usageKey: `number-month:${n.id}:${start.toISOString().slice(0, 10)}`, serviceLocation: n.data.country };
    const ours = n.deletedAt === null && (n.data.source === 'bought' || n.data.source === 'ported') && !isWhatsApp(n.data);
    if (ours && n.data.status === 'released' && n.data.releasedAt !== null && Date.parse(n.data.releasedAt) > start.getTime()) return charged;
    if (ours && n.data.status === 'released' && !gone(n.data, now)) return { what: 'pause' };
    return numberBilled(n) ? charged : { what: 'stop' };
  }
  const c = await load<CampaignLike>(db, where, CAMPAIGN, d.id);
  if (c === null || !campaignBilled(c)) return { what: 'stop' };
  return {
    what: 'charge',
    item: await campaignItem(db, where, c),
    name: `the ${c.data.useCase} A2P campaign`,
    usageKey: `a2p-campaign-month:${c.id}:${start.toISOString().slice(0, 7)}`,
    serviceLocation: 'US',
  };
}

async function billedHere(db: ClientBase, where: Where, kind: 'number' | 'campaign', id: string, lock = false): Promise<{ kind: 'number'; obj: Obj<NumberData>; name: string } | { kind: 'campaign'; obj: Obj<CampaignData>; name: string } | null> {
  if (kind === 'number') {
    const n = await load<NumberData>(db, where, NUMBER, id, { lock });
    return n !== null && numberBilled(n) ? { kind, obj: n, name: n.data.name } : null;
  }
  const c = await load<CampaignData>(db, where, CAMPAIGN, id, { lock });
  return c !== null && campaignBilled(c) ? { kind, obj: c, name: `the ${c.data.useCase} A2P campaign` } : null;
}

async function othersDueBy(db: ClientBase, where: Where, d: MonthData, start: Date, priced: (item: string) => boolean): Promise<string[]> {
  const out: string[] = [];
  for (const e of await dueEvents(db, 'phone.month:')) {
    if (e.key === monthKey(d.id)) continue;
    const m = MonthData.safeParse(e.data);
    if (!m.success || utcDay(monthStart(m.data.from, m.data.n)) > utcDay(start)) continue;
    if (m.data.kind === 'campaign') {
      out.push(m.data.item);
      continue;
    }
    const n = await load<NumberData>(db, where, NUMBER, m.data.id);
    if (n !== null && numberBilled(n)) out.push(monthItem(n.data.type, n.data.country, priced));
  }
  return out;
}

export function monthTools(deps: Deps): AnyTool[] {
  const months = phoneTool({
    name: MONTHS_TOOL,
    title: 'Charge a monthly carrier fee',
    description:
      "For the platform's timers only: charges the Wallet the month the carrier bills us for a number while it is held, or for an A2P campaign while it is approved, and plans the next. A month the Wallet cannot cover is charged all the same, as the carrier bills it, and the Wallet keeps it owed; the business is told ahead in Needs attention.",
    input: DueEvent,
    output: z.object({ id: z.uuid().nullable(), outcome: z.enum(['funded', 'short', 'charged', 'paused', 'stopped', 'none']) }),
    tables: ['engine.scheduled_event', 'phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'A month the carrier billed cannot be taken back.' },
    principals: ['system'],
    permission: SETTINGS,
    settles: true,
    spends: {
      estimate: (input, price) => {
        const item = MonthData.safeParse(input.data);
        return { ...money(item.success ? (guideFee(pricedWith(deps, price), item.data.item) ?? 0) : 0), description: 'A month the carrier bills' };
      },
      whenRefused: 'handler',
    },
    examples: [{ eventId: EXAMPLE_ID, type: MONTH_EVENT, recordKind: NUMBER, recordId: EXAMPLE_ID, data: { kind: 'number', id: EXAMPLE_ID, item: 'number.local.month', from: '2026-10-09T09:00:00.000Z', n: 1 }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      if (!(await takeDue(db, input.eventId))) return kept(context, { id: null, outcome: 'none' as const });
      const parsed = MonthData.safeParse(input.data);
      if (!parsed.success) return kept(context, { id: null, outcome: 'none' as const });
      const d = parsed.data;
      const start = monthStart(d.from, d.n);
      const due = await dueOf(db, where, d, start, deps.now(), pricedBy(deps));
      const key = feeOwedKey(d.kind, d.id);
      const about = d.kind === 'number' ? { numberId: d.id } : { campaignId: d.id };
      const base: MonthData = { kind: d.kind, id: d.id, from: d.from, n: d.n, item: due.what === 'charge' ? due.item : d.item };

      const holds: { id: string; item: string }[] = [];
      let refused: string | null = null;
      const hold = async (item: string): Promise<boolean> => {
        const got = await context.reserve({ item, units: 1 });
        if (got?.status === 'refused') {
          refused = got.reason;
          return false;
        }
        if (got) holds.push({ id: got.id, item: got.item });
        return got !== null && got !== undefined;
      };
      const refusal = (): string | null => refused;
      const uncharged = (outcome: 'paused' | 'stopped') => {
        event(context, `phone.${d.kind}.months-${outcome}`, { ...about, attentionResolved: key }, d.id);
        return { id: d.id, outcome };
      };

      if (d.phase === 'fund') {
        await planMonth(context, db, { ...base, phase: 'charge' });
        if (due.what !== 'charge') return kept(context, { id: d.id, outcome: 'funded' as const });
        for (const item of [due.item, ...(await othersDueBy(db, where, d, start, pricedBy(deps)))]) if (!(await hold(item))) break;
        const reason = refusal();
        if (reason === null || !SHORT.has(reason) || (await dueEvents(db, arrearsKey(d.id))).length > 0) return kept(context, { id: d.id, outcome: 'funded' as const });
        for (const [i, h] of holds.entries()) charge(context, `month:${input.eventId}:${i}`, { item: h.item, quantity: 0, reservationId: h.id });
        const wallet = walletOf(reason === 'client_wallet_empty' ? 'sub-account' : 'account', where);
        const day = start.toISOString().slice(0, 10);
        const attention = {
          key,
          kind: 'phone-fee-owed',
          title: `Fund the Wallet for ${due.name}'s monthly fee by ${day}`,
          detail:
            `The carrier bills us for ${due.name} every month ${d.kind === 'number' ? 'it is held' : 'it is approved'}, next on ${day}, and ${wallet.name} cannot cover it now. ` +
            'Top it up before then: the fee is charged on that day either way, and one the Wallet cannot pay stays owed, so paid actions such as texts and calls wait until a top-up. ' +
            (d.kind === 'number' ? `Release ${due.name} if you no longer need it, so it stops costing.` : 'Delete the campaign if you no longer need it, so it stops costing.'),
          about: { kind: d.kind === 'number' ? 'phone-number' : 'a2p-campaign', id: d.id },
          ...wallet.funding,
          deadline: start.toISOString(),
        };
        event(context, `phone.${d.kind}.month-unfunded`, { ...about, month: start.toISOString(), attention }, d.id);
        return { id: d.id, outcome: 'short' as const };
      }
      if (due.what === 'stop') return uncharged('stopped');
      if (d.key === undefined) await planMonth(context, db, { ...base, n: d.n + 1 });
      if (due.what === 'pause') return uncharged('paused');
      const held = (await hold(due.item)) ? holds.shift() : undefined;
      charge(context, due.usageKey, { item: due.item, quantity: 1, happenedAt: start.toISOString(), ...(due.serviceLocation === null ? {} : { serviceLocation: due.serviceLocation }), ...(held ? { reservationId: held.id } : {}) });
      if (held) {
        event(context, `phone.${d.kind}.month-charged`, { ...about, month: start.toISOString(), attentionResolved: key }, d.id);
        return { id: d.id, outcome: 'charged' as const };
      }
      if ((await dueEvents(db, arrearsKey(d.id))).length === 0) await planArrears(context, db, { id: d.id, ...(d.kind === 'campaign' ? { kind: 'campaign' as const } : {}) }, context.now() + CHECK_AFTER_MS);
      event(context, `phone.${d.kind}.month-charged`, { ...about, month: start.toISOString() }, d.id);
      return { id: d.id, outcome: 'charged' as const };
    },
  });

  const arrears = phoneTool({
    name: ARREARS_TOOL,
    title: "Act on a Wallet's arrears for a number or campaign",
    description: `For the platform's timers only: while the Wallet that pays for a number or an A2P campaign is in arrears (carrier fees deferred, or a balance below zero from them), says so in Needs attention; after 30 days without a break it warns, in Needs attention and by a Notification to the Account's Owners, and 7 days after the warning, if the same arrears still stand, releases the number (restorable for ${RECOVER_DAYS} days) or deletes the campaign at the carriers (one they suspended they end themselves). Paying the arrears off in full ends them. It runs in a paused Sub-account too; in one in its Account's trash it does nothing, and looks again a day later.`,
    input: DueEvent,
    output: z.object({ id: z.uuid().nullable(), outcome: z.enum(['owed', 'warned', 'released', 'deleted', 'paid', 'stopped', 'none']) }),
    tables: ['engine.scheduled_event', 'phone.objects'],
    includes: [DISCONNECT_UNPAID, ARREARS_READ],
    actionClass: 'irreversible',
    undo: { none: 'A number released at the carrier is restored from Phone numbers, as its notice says; a campaign deleted there is registered again.' },
    principals: ['system'],
    permission: SETTINGS,
    settles: true,
    examples: [{ eventId: EXAMPLE_ID, type: ARREARS_EVENT, recordKind: NUMBER, recordId: EXAMPLE_ID, data: { id: EXAMPLE_ID }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const none = () => kept(context, { id: null, outcome: 'none' as const });
      let { db, where } = here(context);
      const parsed = ArrearsData.safeParse(input.data);
      if (!parsed.success) {
        await takeDue(db, input.eventId);
        return none();
      }
      const d = parsed.data;
      const kind = d.kind ?? 'number';
      const now = context.now();
      if (!(await stillDue(db, input.eventId))) return none();
      if (where.subAccountId !== null && !(await live(db, where.subAccountId))) {
        if (!(await takeDue(db, input.eventId))) return none();
        await planArrears(context, db, d, now + CHECK_EVERY_MS);
        return kept(context, { id: d.id, outcome: 'none' as const });
      }
      const oldest = (await arrearsOf(context))[0] ?? null;
      const same = oldest !== null && oldest.wallet === d.wallet && oldest.since === d.since;
      const releasing = same && d.releaseAt !== undefined && now >= Date.parse(d.releaseAt);
      if (releasing) {
        const held = await billedHere(db, where, kind, d.id);
        if (held?.kind === 'number') await releaseAtCarrier(context, deps, [held.obj]);
        if (held?.kind === 'campaign' && campaignStatus(held.obj.data) !== 'suspended') await withdrawCampaign(context, deps, db, where, held.obj);
        ({ db, where } = here(context));
      }
      if (!(await takeDue(db, input.eventId))) return none();
      const key = feeOwedKey(kind, d.id);
      const told = d.since !== undefined;
      const about = kind === 'number' ? { numberId: d.id } : { campaignId: d.id };
      const held = await billedHere(db, where, kind, d.id, true);
      if (held === null) {
        if (!told) return kept(context, { id: d.id, outcome: 'stopped' as const });
        event(context, `phone.${kind}.arrears-ended`, { ...about, attentionResolved: key }, d.id);
        return { id: d.id, outcome: 'stopped' as const };
      }
      const name = held.name;
      const what = `The carrier bills us for ${name} every month ${kind === 'number' ? 'it is held' : 'it is approved'}`;
      const owners = await ownersOf(db);
      const notify = (title: string, body: string) => (owners.length === 0 ? {} : { notify: { userIds: owners, kind: 'phone.fee-overdue', title, body, recordId: d.id } });
      const day = (at: number | string) => iso(typeof at === 'string' ? Date.parse(at) : at).slice(0, 10);

      if (releasing && d.wallet !== undefined && d.since !== undefined) {
        const wallet = walletOf(d.wallet, where);
        if (held.kind === 'number') {
          await releaseNumber(context, db, held.obj, deps, { unpaid: true });
          const title = `${name} was released: its carrier fees went unpaid`;
          const body = `${what}, and ${wallet.name} had owed carrier fees since ${day(d.since)}, so it was released: its calls and texts stopped. ${await billingFirst(db)}The carrier keeps a released number for ${RECOVER_DAYS} days: top up ${wallet.name}, then restore it from Phone numbers within ${RECOVER_DAYS} days to keep it.`;
          event(context, 'phone.number.released', { numberId: d.id, number: held.obj.data.number, unpaidSince: d.since, attentionResolved: key, ...notify(title, body) }, d.id);
          event(context, 'phone.number.fee-released', { numberId: d.id, attention: { key: feeReleasedKey(d.id), kind: 'phone-fee-released', title, detail: body, about: { kind: 'phone-number', id: d.id }, ...wallet.funding } }, d.id);
          return { id: d.id, outcome: 'released' as const };
        }
        if (campaignStatus(held.obj.data) !== 'suspended') {
          await deleteCampaign(context, deps, db, where, held.obj);
          const title = `${name} was deleted: its carrier fees went unpaid`;
          const body = `${what}, and ${wallet.name} had owed carrier fees since ${day(d.since)}, so it was deleted at the carriers: its numbers left it, and their texts to US numbers stopped. Top up ${wallet.name} and register a campaign again to text US numbers; it is vetted and charged again.`;
          event(context, 'phone.campaign.fee-deleted', { campaignId: d.id, attentionResolved: key, ...notify(title, body) }, d.id);
          return { id: d.id, outcome: 'deleted' as const };
        }
        await planArrears(context, db, d, now + CHECK_EVERY_MS);
        return kept(context, { id: d.id, outcome: 'warned' as const });
      }
      if (oldest === null) {
        if (!told) return kept(context, { id: d.id, outcome: 'paid' as const });
        event(context, `phone.${kind}.arrears-ended`, { ...about, attentionResolved: key }, d.id);
        return { id: d.id, outcome: 'paid' as const };
      }
      const wallet = walletOf(oldest.wallet, where);
      const [shown] = oldest.wallet === 'sub-account' || oldest.owed === undefined ? [oldest.owed] : await shownTo(deps, where, [], [oldest.owed]);
      const accountSees = (text: (owed: Money | undefined) => string) => (shown === oldest.owed ? {} : { accountSees: text(oldest.owed) });
      const tell: ArrearsData = { id: d.id, ...(d.kind === undefined ? {} : { kind: d.kind }), wallet: oldest.wallet, since: oldest.since };
      const subject = { kind: kind === 'number' ? 'phone-number' : 'a2p-campaign', id: d.id };
      const ends = kind === 'number' ? `${name} is released: its calls and texts stop, and it can be restored for ${RECOVER_DAYS} days after, while the carrier keeps it` : `${name} is deleted at the carriers: its numbers leave it and their texts to US numbers stop, and one registered again is vetted and charged again`;
      if (same && d.releaseAt !== undefined) {
        await planArrears(context, db, { ...tell, releaseAt: d.releaseAt }, Math.min(now + CHECK_EVERY_MS, Date.parse(d.releaseAt)));
        return kept(context, { id: d.id, outcome: 'warned' as const });
      }
      if (now >= Date.parse(oldest.since) + ARREARS_WARN_MS) {
        const releaseAt = now + ARREARS_NOTICE_MS;
        const title = `${name} will be ${kind === 'number' ? 'released' : 'deleted'} on ${day(releaseAt)}: ${wallet.name} owes its carrier fees`;
        const first = await billingFirst(db);
        const body = (owed: Money | undefined) => `${what}, and ${wallet.name} has owed carrier fees since ${day(oldest.since)}. ${first}Top it up ${topUpBy(owed)} by ${day(releaseAt)}, or ${ends}.`;
        event(context, `phone.${kind}.fee-overdue`, { ...about, attention: { key, kind: 'phone-fee-owed', title, detail: body(shown ?? undefined), ...accountSees(body), about: subject, ...wallet.funding, deadline: iso(releaseAt) }, ...notify(title, body(oldest.owed)) }, d.id);
        await planArrears(context, db, { ...tell, releaseAt: iso(releaseAt) }, Math.min(now + CHECK_EVERY_MS, releaseAt));
        return { id: d.id, outcome: 'warned' as const };
      }
      await planArrears(context, db, tell, Math.min(now + CHECK_EVERY_MS, Date.parse(oldest.since) + ARREARS_WARN_MS));
      if (same) return kept(context, { id: d.id, outcome: 'owed' as const });
      const title = `The monthly fee for ${name} is owed`;
      const first = await billingFirst(db);
      const body = (owed: Money | undefined) => `${what}, and ${wallet.name} could not pay its carrier fees, so they are owed since ${day(oldest.since)}. ${first}Top it up ${topUpBy(owed)}: until then paid actions such as texts and calls wait, and after 30 days owed ${name} is ${kind === 'number' ? 'released' : 'deleted'}. ${kind === 'number' ? `Release ${name}` : 'Delete the campaign'} if you no longer need it, so it stops costing.`;
      event(context, `phone.${kind}.fee-owed`, { ...about, attention: { key, kind: 'phone-fee-owed', title, detail: body(shown ?? undefined), ...accountSees(body), about: subject, ...wallet.funding } }, d.id);
      return { id: d.id, outcome: 'owed' as const };
    },
  });
  return [months, arrears];
}
