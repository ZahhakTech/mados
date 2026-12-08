// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, modelCall, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Millionths } from '../money.ts';
import { type Deps, NOT_COPIED, PRINCIPALS, USD, dbOf, decimalsOf, invalid, money, notFound, reach, serviceFor, subInReach, subName, utcMonth } from './common.ts';
import { Id, Money, Reservation, WalletView } from './shapes.ts';
import { accountSpentSince, accountWallet, inUnits, subAutoRecharge, subWallet, subWalletOut, summaryLines, topUpsWaiting } from './views.ts';

const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

function upToMinor(amount: Millionths, currency: string): Millionths {
  const step = 10n ** BigInt(6 - decimalsOf(currency));
  return ((amount + step - 1n) / step) * step;
}

async function alertLevelOf(db: ClientBase, accountId: string, subAccountId: string | null) {
  const r = await db.query<{ level: string | null; currency: string }>(
    `select level::text, currency from wallet.alert_setting where account_id = $1 and sub_account_id is not distinct from $2::uuid`,
    [accountId, subAccountId],
  );
  const row = r.rows[0];
  return row?.level == null ? null : money(row.level, row.currency);
}

export function balanceTools(deps: Deps): AnyTool[] {
  const get = defineTool({
    name: 'wallet.get',
    title: 'Read the Wallet',
    description:
      "Use this to see how much money is left and who pays, with this month's spend. At Account scope with no input, its summary gives the Account Wallet's balance and spend and, for each Sub-account, who pays, what is left and what it spent, in the currency's own unit. The rest is in millionths: the Account Wallet's row, every Budget slice, what is reserved, today's top-up limit and automatic top-up, and with subAccountId that Sub-account's Sub-account Wallet too. From a Sub-account: its own Sub-account Wallet only.",
    askedAs: ['how much is left', 'who pays', 'wallet balance', 'balance', 'money left'],
    input: z.object({ subAccountId: Id.optional() }),
    output: WalletView,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}],
    mcp: { core: false },
    handler: async (input, context) => {
      const { accountId, subAccountId: scope } = context.tenant;
      const month = utcMonth(deps.now());
      const since = new Date(`${month}-01T00:00:00Z`);
      const summarise = modelCall(context.surface, context.tenant.principal.kind);
      if (scope !== null) {
        if (input.subAccountId !== undefined && input.subAccountId !== scope) throw notFound();
        await serviceFor(deps).ensureRebilledWallet(accountId, scope);
        const own = await subWallet(deps.migrator, accountId, scope);
        const w = serviceFor(deps);
        const held = await w.balanceOwing(accountId);
        const accountPays = held.accountRow - held.short > 0n;
        const slice = await deps.migrator.query<{ free: string }>(
          `select (b.available - coalesce((select sum(d.slice_amount) from wallet.deferred_charge d
                     where d.account_id = b.account_id and d.sub_account_id = b.sub_account_id and d.applied_at is null), 0))::text as free
             from wallet.balance_row b where b.account_id = $1 and b.kind = 'slice' and b.sub_account_id = $2`,
          [accountId, scope],
        );
        const paysHere = accountPays || BigInt(slice.rows[0]?.free ?? '0') > 0n || !(deps.boughtFromUs('twilio') || deps.boughtFromUs('ses'));
        return {
          account: null,
          accountPays,
          paysHere,
          subAccountWallet: own
            ? {
                ...subWalletOut(own),
                alertLevel: await alertLevelOf(dbOf(context), accountId, scope),
                autoRecharge: await subAutoRecharge(deps, dbOf(context), accountId, scope),
                topUpsWaiting: await topUpsWaiting(deps.migrator, accountId, scope),
              }
            : null,
          ...(own ? {} : { note: `${await subName(deps.migrator, scope)} has no Sub-account Wallet: its usage is paid from the Account Wallet, from its Budget slice. Read the balance and the slice at Account scope (with no Sub-account chosen), which an Account Admin or a connection that covers the whole Account can.` }),
          ...(summarise ? { summary: { month, subAccounts: await summaryLines(deps, accountId, [scope], since, false) } } : {}),
        };
      }
      const ids = await reach(context);
      let sub = null;
      if (input.subAccountId !== undefined) {
        await subInReach(context, input.subAccountId);
        await serviceFor(deps).ensureRebilledWallet(accountId, input.subAccountId);
        const found = await subWallet(deps.migrator, accountId, input.subAccountId);
        if (!found) {
          const name = await subName(deps.migrator, input.subAccountId);
          throw invalid('subAccountId', `${name} has no Sub-account Wallet: this Account does not rebill ${name}, so its usage is paid from its Budget slice.`);
        }
        sub = {
          ...subWalletOut(found),
          alertLevel: await alertLevelOf(dbOf(context), accountId, input.subAccountId),
          autoRecharge: await subAutoRecharge(deps, dbOf(context), accountId, input.subAccountId),
          topUpsWaiting: await topUpsWaiting(deps.migrator, accountId, input.subAccountId),
        };
      }
      const account = await accountWallet(deps, dbOf(context), accountId, ids);
      const summary = summarise
        ? {
            month,
            account: { left: inUnits(BigInt(account.balance.amountMicros), USD), spentThisMonth: inUnits(await accountSpentSince(deps, accountId, ids, since), USD) },
            subAccounts: await summaryLines(deps, accountId, input.subAccountId === undefined ? ids : [input.subAccountId], since, true),
          }
        : null;
      const slices = summarise ? await withoutEmptyTrashed(deps, accountId, account.slices) : account.slices;
      return { account: { ...account, slices, alertLevel: await alertLevelOf(dbOf(context), accountId, null) }, subAccountWallet: sub, ...(summary ? { summary } : {}) };
    },
  });

  const reservation = defineTool({
    name: 'wallet.reservations.get',
    title: 'Read a reservation',
    description:
      'Reads one reservation of a paid operation: what it held, what settled and what was released, on the Budget slice at our prices (Account staff only) and on the Sub-account Wallet at the Account\'s prices.',
    input: z.object({ id: Id }),
    output: Reservation,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const r = await deps.migrator.query<ReservationRow>(
        `${RESERVATION_COLUMNS}
           from wallet.reservation where id = $1 and account_id = $2`,
        [input.id, context.tenant.accountId],
      );
      const row = r.rows[0];
      if (!row) throw notFound();
      await subInReach(context, row.sub_account_id);
      return reservationOut(deps, context, row);
    },
  });

  const settled = defineTool({
    name: 'wallet.settled.get',
    title: "Ask whether a Sub-account's Wallet is settled",
    description: "Whether a Sub-account offered to this Account in a handover (or one of its own) has a Sub-account Wallet balance still to settle with its client: yes or no, never an amount.",
    input: z.object({ subAccountId: Id }),
    output: z.object({ settled: z.boolean() }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await dbOf(context).query<{ settled: boolean | null }>('SELECT wallet.offered_sub_account_settled($1::uuid) AS settled', [input.subAccountId]);
      const answer = found.rows[0]?.settled ?? null;
      if (answer === null) throw notFound();
      return { settled: answer };
    },
  });

  const open = defineTool({
    name: 'wallet.reservations.list',
    title: 'List open reservations',
    description:
      "The reservations still open (held, or unknown while a provider's answer is awaited), oldest first: the money each holds back from what the Wallet can spend, on the Budget slice at our prices (Account staff only) and on the Sub-account Wallet at the Account's prices. In a Sub-account its own; at Account scope every Sub-account in reach, or the one named.",
    input: z.object({ subAccountId: Id.optional() }),
    output: z.object({ reservations: z.array(Reservation) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}, { subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.subAccountId !== undefined) await subInReach(context, input.subAccountId);
      const places = input.subAccountId !== undefined ? [input.subAccountId] : context.tenant.subAccountId !== null ? [context.tenant.subAccountId] : await reach(context);
      const r = await deps.migrator.query<ReservationRow>(
        `${RESERVATION_COLUMNS}
           from wallet.reservation
          where account_id = $1 and sub_account_id = any($2::uuid[]) and state in ('held', 'unknown')
          order by created_at, id
          limit 500`,
        [context.tenant.accountId, places],
      );
      const reservations = [];
      for (const row of r.rows) reservations.push(await reservationOut(deps, context, row));
      return { reservations };
    },
  });

  const arrears = defineTool({
    name: 'wallet.arrears.get',
    title: "Ask whether a Sub-account's Wallets are in arrears",
    description:
      "For the platform's jobs only: whether the Sub-account's Wallets owe carrier fees (a number's month, an A2P fee) they could not pay, as a charge waiting deferred or a balance below zero, and since when without a break: the Account's Wallet (through the Sub-account's Budget slice) and the Sub-account Wallet, oldest first, each with the least a top-up of it must bring to pay them off (`owed`, rounded up to the currency's minor unit). Paid off in full, a Wallet is no longer in arrears.",
    input: z.object({}),
    output: z.object({ arrears: z.array(z.object({ wallet: z.enum(['account', 'sub-account']), since: z.string(), owed: Money })) }),
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: ['system'],
    settles: true,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (_input, context) => {
      const subAccountId = context.tenant.subAccountId;
      if (subAccountId === null) throw notFound();
      const found = await serviceFor(deps).arrearsOf(context.tenant.accountId, subAccountId);
      return { arrears: found.map((a) => ({ wallet: a.wallet, since: a.since.toISOString(), owed: money(upToMinor(a.owed, a.currency), a.currency) })) };
    },
  });

  return [get, reservation, open, settled, arrears];
}

type ReservationRow = {
  id: string;
  account_id: string;
  sub_account_id: string;
  op_id: string;
  item: string;
  units: string;
  state: z.infer<typeof Reservation>['state'];
  price_version: number;
  is_batch: boolean;
  rebill: boolean;
  unit_slice: string;
  unit_sub: string;
  extensions: number;
  created_at: Date;
  closed_at: Date | null;
};

const RESERVATION_COLUMNS = `select id, account_id, sub_account_id, op_id, item, units::text, state, price_version, is_batch, rebill, unit_slice::text, unit_sub::text,
       extensions, created_at, closed_at`;

async function reservationOut(deps: Deps, context: ToolContext, row: ReservationRow): Promise<z.infer<typeof Reservation>> {
  const sums = await deps.migrator.query<{ ledger: string; kind: string; amount: string }>(
    `select ledger, kind, sum(amount)::text as amount from wallet.line
      where sub_account_id = $1
        and (op_id = $2 or op_id like $3 or op_id like $4 or op_id like $5
             or op_id in (select u.op_id from wallet.usage_event u where u.sub_account_id = $1 and u.reservation_id = $6))
      group by ledger, kind`,
    [row.sub_account_id, row.op_id, `${row.op_id}:%`, `${row.id}:ext:%`, `expire:${row.id}:%`, row.id],
  );
  const split = (usd: boolean) => {
    let reserved = 0n;
    let settled = 0n;
    let released = 0n;
    for (const s of sums.rows) {
      if ((s.ledger === USD) !== usd) continue;
      const a = BigInt(s.amount);
      if (s.kind === 'reserve') reserved += a;
      else if (s.kind === 'settle' || s.kind === 'charge') settled += a;
      else if (s.kind === 'release' || s.kind === 'expire') released += a;
    }
    if (row.is_batch) reserved = BigInt(row.units) * BigInt(usd ? row.unit_slice : row.unit_sub);
    return { reserved, settled, released };
  };
  const agency = row.rebill ? sums.rows.find((s) => s.ledger !== USD)?.ledger ?? (await subWallet(deps.migrator, row.account_id, row.sub_account_id))?.currency ?? null : null;
  const currency = agency === null ? null : agency.includes('-') ? agency.slice(agency.lastIndexOf('-') + 1) : agency;
  const out = (x: { reserved: Millionths; settled: Millionths; released: Millionths }, c: string) => ({
    reserved: money(x.reserved, c),
    settled: money(x.settled, c),
    released: money(x.released, c),
  });
  return {
    id: row.id,
    subAccountId: row.sub_account_id,
    opId: row.op_id,
    item: row.item,
    units: Number(row.units),
    state: row.state,
    priceVersion: row.price_version,
    slice: context.tenant.subAccountId === null ? out(split(true), USD) : null,
    subAccountWallet: row.rebill && currency !== null ? out(split(false), currency) : null,
    extensions: row.extensions,
    createdAt: row.created_at.toISOString(),
    closedAt: row.closed_at?.toISOString() ?? null,
  };
}

async function withoutEmptyTrashed<S extends { subAccountId: string; available: { amountMicros: number }; reserved: { amountMicros: number } }>(
  deps: Pick<Deps, 'migrator'>,
  accountId: string,
  slices: readonly S[],
): Promise<S[]> {
  const empty = slices.filter((x) => x.available.amountMicros === 0 && x.reserved.amountMicros === 0).map((x) => x.subAccountId);
  if (empty.length === 0) return [...slices];
  const r = await deps.migrator.query<{ id: string }>(`select id from sub_accounts where account_id = $1 and id = any($2::uuid[]) and deleted_at is not null`, [accountId, empty]);
  const trashed = new Set(r.rows.map((row) => row.id));
  return slices.filter((x) => !trashed.has(x.subAccountId));
}
