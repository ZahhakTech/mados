// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inputKey, readCursor, readPosition, registerKindHooks, toCsv, writeCursor, writeListPosition } from '@mados/record-core';
import { defineTool, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { shownPrices } from '../follower.ts';
import { uuidv7 } from '../ids.ts';
import { WalletRefusal } from '../wallet.ts';
import {
  type Deps,
  NOT_COPIED,
  PRINCIPALS,
  USD,
  WITH_OPERATORS,
  dbOf,
  derivedId,
  invalid,
  money,
  notFound,
  principalOf,
  reach,
  requireOperator,
  serviceFor,
  spendReach,
  subInReach,
} from './common.ts';
import { ExportJob, Id, Instant, LocalDate, Money, PageInput, ReconciliationItem, Reversal, UsageEvent, page } from './shapes.ts';
import { REBILL_KINDS, type RebillKind, kindOf } from './rebilling.ts';
import { rebillingCurrency } from './views.ts';

const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

type ReversalState = z.infer<typeof Reversal>['status'];
interface RequestRow {
  id: string;
  account_id: string;
  sub_account_id: string | null;
  usage_ids: string[];
  amount: string;
  reason: string;
  state: ReversalState;
  failure: string | null;
  principal_id: string;
  created_at: Date;
  answered_at: Date | null;
}
const REQUEST_COLUMNS = 'r.id, r.account_id, r.sub_account_id, r.usage_ids, r.amount::text as amount, r.reason, r.state, r.failure, r.principal_id, r.created_at, r.answered_at';
const STUCK_MS = 10 * 60_000;

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join() === [...b].sort().join();

export function reversalApplier(deps: Deps, onError: (error: unknown) => void) {
  return {
    async apply(): Promise<void> {
      const { rows } = await deps.migrator.query<RequestRow>(`select ${REQUEST_COLUMNS} from wallet.reversal_request r where r.state = 'requested' order by r.created_at limit 50`);
      for (const r of rows) {
        try {
          const held = (
            await deps.migrator.query<{ usage_id: string; sub_account_id: string; item: string; amount: string }>(
              'select usage_id, sub_account_id, item, amount::text as amount from wallet.reversal_usage where account_id = $1 and request_id = $2 order by usage_id',
              [r.account_id, r.id],
            )
          ).rows;
          const w = serviceFor(deps);
          for (const sub of [...new Set(held.map((c) => c.sub_account_id))].sort()) await w.hourClose(sub, undefined, r.account_id);
          await w.reversals({
            accountId: r.account_id,
            requestId: r.id,
            items: held.map((c) => ({ item: c.item, amount: BigInt(c.amount), opId: `reversal:${c.usage_id}` })),
            actor: { kind: 'operator', id: r.principal_id },
            approvedBy: 'the Account',
            reason: r.reason,
          });
        } catch (error) {
          if (!(error instanceof WalletRefusal)) {
            onError(error);
            if (deps.now() - r.created_at.getTime() > STUCK_MS) {
              await deps.migrator.query(
                `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at)
                 select $1::uuid, 'reversal_not_applied', $2::uuid, $3::uuid, $4::jsonb, $5::timestamptz
                  where not exists (select 1 from wallet.internal_alert a where a.kind = 'reversal_not_applied' and a.detail ->> 'request' = $6::text)`,
                [uuidv7(deps.now()), r.account_id, r.sub_account_id, JSON.stringify({ request: r.id, why: String(error).slice(0, 500) }), new Date(deps.now()), r.id],
              );
            }
            continue;
          }
          await deps.migrator.query(
            `with f as (update wallet.reversal_request set state = 'failed', failure = $3, answered_at = $4 where account_id = $1 and id = $2 and state = 'requested' returning account_id, id, sub_account_id),
                  d as (delete from wallet.reversal_usage u using f where u.account_id = f.account_id and u.request_id = f.id)
             insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at)
             select $5::uuid, 'reversal_refused', f.account_id, f.sub_account_id, jsonb_build_object('request', f.id, 'why', $3::text), $4 from f`,
            [r.account_id, r.id, error.message, new Date(deps.now()), uuidv7(deps.now())],
          );
        }
      }
    },
  };
}

interface UsageRow {
  id: string;
  sub_account_id: string;
  op_id: string;
  item: string;
  direction: 'outbound' | 'inbound' | 'emergency';
  quantity: string;
  quantity_out: string;
  price_version: number;
  outcome: z.infer<typeof UsageEvent>['outcome'];
  provider_ref: string | null;
  happened_at: Date;
  happened_exact: string;
  charge: string;
  client_charge: string;
  rebilled: boolean;
  reversal: { id: string; status: ReversalState; failure: string | null } | null;
}

interface Filter {
  subs: string[];
  item: string | undefined;
  from: string | undefined;
  to: string | undefined;
}

async function usageFilter(deps: Deps, context: ToolContext, input: { subAccountId?: string | undefined; item?: string | undefined; from?: string | undefined; to?: string | undefined }): Promise<Filter> {
  if (input.from !== undefined && input.to !== undefined && input.to < input.from) {
    throw invalid('to', `The range ends before it starts: ${input.to} is before ${input.from}.`);
  }
  if (input.subAccountId !== undefined) {
    await subInReach(context, input.subAccountId);
    return { subs: [input.subAccountId], item: input.item, from: input.from, to: input.to };
  }
  return { subs: await spendReach(context, deps.migrator), item: input.item, from: input.from, to: input.to };
}

const USAGE_ROWS = `
  with c as (
    select l.sub_account_id, l.op_id,
           coalesce(sum(case when l.kind = 'credit' then -l.amount else l.amount end) filter (where l.ledger = 'USD'), 0) as charge,
           coalesce(sum(case when l.kind = 'credit' then -l.amount else l.amount end) filter (where l.ledger <> 'USD'), 0) as client_charge
      from wallet.line l
     where l.sub_account_id = any($2::uuid[]) and l.kind in ('settle', 'charge', 'credit')
     group by l.sub_account_id, l.op_id)
  select u.id, u.sub_account_id, u.op_id, u.item, u.direction, u.quantity::text, u.quantity_out::text, u.price_version, u.outcome,
         u.provider_ref, u.happened_at, to_char(u.happened_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as happened_exact,
         coalesce(c.charge, 0)::text as charge, coalesce(c.client_charge, 0)::text as client_charge,
         exists (select 1 from wallet.balance_row b where b.kind = 'sub_wallet' and b.account_id = $1 and b.sub_account_id = u.sub_account_id) as rebilled,
         (select jsonb_build_object('id', r.id, 'status', r.state, 'failure', r.failure) from wallet.reversal_request r
           where r.account_id = u.account_id and u.id = any(r.usage_ids) order by r.created_at desc limit 1) as reversal
    from wallet.usage_event u
    left join c on c.sub_account_id = u.sub_account_id and c.op_id = u.op_id
   where u.account_id = $1 and u.sub_account_id = any($2::uuid[])
     and ($3::text is null or u.item = $3)
     and ($4::date is null or u.happened_at >= $4::date)
     and ($5::date is null or u.happened_at < $5::date + 1)`;

const USAGE_SQL = `${USAGE_ROWS}
   order by u.happened_at, u.id`;

const USAGE_PAGE_SQL = `${USAGE_ROWS}
     and ($6::timestamptz is null or (u.happened_at, u.id) < ($6::timestamptz, $7::uuid))
   order by u.happened_at desc, u.id desc
   limit $8`;

const USAGE_TOTALS_SQL = `
  select count(*)::int as count, coalesce(sum(t.charge::numeric), 0)::text as charge,
         coalesce(sum(t.client_charge::numeric) filter (where t.rebilled), 0)::text as client_charge, coalesce(bool_or(t.rebilled), false) as rebilled
    from (${USAGE_ROWS}) t`;

const MARGIN_SQL = `
  with c as (
    select l.sub_account_id, l.op_id,
           coalesce(sum(case when l.kind = 'credit' then -l.amount else l.amount end) filter (where l.ledger = 'USD'), 0) as charge,
           coalesce(sum(case when l.kind = 'credit' then -l.amount else l.amount end) filter (where l.ledger <> 'USD'), 0) as client_charge
      from wallet.line l
     where l.sub_account_id = any($2::uuid[]) and l.kind in ('settle', 'charge', 'credit')
     group by l.sub_account_id, l.op_id)
  select u.sub_account_id, to_char(u.happened_at at time zone 'UTC', $5) as period, u.item,
         sum(u.quantity)::text as units, sum(coalesce(c.charge, 0))::text as charge, sum(coalesce(c.client_charge, 0))::text as client_charge,
         exists (select 1 from wallet.balance_row b where b.kind = 'sub_wallet' and b.account_id = $1 and b.sub_account_id = u.sub_account_id) as rebilled
    from wallet.usage_event u
    left join c on c.sub_account_id = u.sub_account_id and c.op_id = u.op_id
   where u.account_id = $1 and u.sub_account_id = any($2::uuid[])
     and u.happened_at >= $3::date and u.happened_at < $4::date + 1
   group by u.sub_account_id, period, u.item
   order by period, u.sub_account_id, u.item`;

const SUMMARY_BY = ['sub-account', 'item', 'month'] as const;
const SUMMARY_MONTHS = 13;

function addMonths(day: string, months: number): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}

async function usageRows(deps: Deps, accountId: string, f: Filter): Promise<UsageRow[]> {
  const r = await deps.migrator.query<UsageRow>(USAGE_SQL, [accountId, f.subs, f.item ?? null, f.from ?? null, f.to ?? null]);
  return r.rows;
}

function usageOut(row: UsageRow, ours: boolean, clientCurrency: string | null) {
  return {
    id: row.id,
    subAccountId: row.sub_account_id,
    opId: row.op_id,
    item: row.item,
    direction: row.direction,
    units: Number(row.quantity),
    unitsOut: Number(row.quantity_out),
    priceVersion: row.price_version,
    outcome: row.outcome,
    charge: ours ? money(row.charge, USD) : null,
    clientCharge: row.rebilled && clientCurrency !== null ? money(row.client_charge, clientCurrency) : null,
    ownProvider: row.outcome === 'own_key',
    providerRef: row.provider_ref,
    happenedAt: row.happened_at.toISOString(),
    reversal: ours ? row.reversal : null,
  };
}

export function usageTools(deps: Deps): AnyTool[] {
  const readsOurs = async (context: ToolContext) => context.tenant.subAccountId === null || (await shownPrices(serviceFor(deps), context.tenant.accountId, context.tenant.subAccountId, [])) === null;
  registerKindHooks('wallet-reversal', { loggedAs: async (context, _place, line) => ((await readsOurs(context)) || line === null || typeof line !== 'object' ? line : { ...line, amount: null }) }, 'wallet');
  const list = defineTool({
    name: 'wallet.usage.list',
    title: 'List usage and charges',
    description:
      "Lists usage events (texts, calls, AI replies), newest first, a page at a time (pass the cursor for the next), with units, the price book version and what each was charged: at our prices for Account staff, and at the Account's prices when it rebills the Sub-account. Totals cover the whole filter and equal the ledger's postings. Days are UTC.",
    input: PageInput.extend({ subAccountId: Id.optional(), item: z.string().optional(), from: LocalDate.optional(), to: LocalDate.optional() }),
    output: page('usage', UsageEvent).extend({ totals: z.object({ count: z.number().int(), charge: Money.nullable(), clientCharge: Money.nullable() }) }),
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
    handler: async (input, context) => {
      const f = await usageFilter(deps, context, input);
      const ours = context.tenant.subAccountId === null;
      const clientCurrency = await rebillingCurrency(deps.migrator, context.tenant.accountId);
      const key = inputKey('wallet.usage.list', input);
      const at = readPosition(input.cursor, key);
      const limit = input.limit ?? 50;
      const filter = [context.tenant.accountId, f.subs, f.item ?? null, f.from ?? null, f.to ?? null];
      const found = (await deps.migrator.query<UsageRow>(USAGE_PAGE_SQL, [...filter, at.after?.at ?? null, at.after?.id ?? null, limit + 1])).rows;
      const rows = found.slice(0, limit);
      const last = rows.at(-1);
      const totals = (await deps.migrator.query<{ count: number; charge: string; client_charge: string; rebilled: boolean }>(USAGE_TOTALS_SQL, filter)).rows[0];
      const rebilled = totals?.rebilled === true;
      return {
        usage: rows.map((r) => usageOut(r, ours, clientCurrency)),
        cursor: found.length > limit && last !== undefined ? writeListPosition({ offset: at.offset + rows.length, asOf: null, after: { at: last.happened_exact, id: last.id } }, key) : null,
        totals: {
          count: totals?.count ?? 0,
          charge: ours ? money(totals?.charge ?? '0', USD) : null,
          clientCharge: rebilled && clientCurrency !== null ? money(totals?.client_charge ?? '0', clientCurrency) : null,
        },
      };
    },
  });

  const margin = defineTool({
    name: 'wallet.rebilling.usage',
    title: 'Sum usage for the rebilling margin',
    description:
      "Usage per Sub-account in reach, UTC day or month and kind of usage (texts, calls, email, AI, numbers): units, what it cost the Account at our prices and what the client was charged at the Account's prices (null when the Sub-account is not rebilled), from the usage events and the ledger. Nested in rebilling.report only.",
    input: z.object({ from: LocalDate, to: LocalDate, subAccountId: Id.optional(), kind: z.enum(REBILL_KINDS).optional(), by: z.enum(['day', 'month']).optional() }),
    output: z.object({
      rows: z.array(z.object({ subAccountId: Id, period: z.string(), kind: z.enum(REBILL_KINDS), units: z.number().int(), cost: Money, charged: Money.nullable() })),
    }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'rebilling', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    nestedIn: ['rebilling.report'],
    examples: [{ from: '2026-11-01', to: '2026-11-05' }],
    handler: async (input, context) => {
      const f = await usageFilter(deps, context, input);
      const clientCurrency = await rebillingCurrency(deps.migrator, context.tenant.accountId);
      const found = await deps.migrator.query<{ sub_account_id: string; period: string; item: string; units: string; charge: string; client_charge: string; rebilled: boolean }>(MARGIN_SQL, [
        context.tenant.accountId,
        f.subs,
        input.from,
        input.to,
        input.by === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD',
      ]);
      const rows = new Map<string, { subAccountId: string; period: string; kind: RebillKind; units: bigint; cost: bigint; charged: bigint | null }>();
      for (const r of found.rows) {
        const kind = kindOf(r.item);
        if (kind === null || (input.kind !== undefined && input.kind !== kind)) continue;
        const key = `${r.sub_account_id}:${r.period}:${kind}`;
        const row = rows.get(key) ?? { subAccountId: r.sub_account_id, period: r.period, kind, units: 0n, cost: 0n, charged: null };
        row.units += BigInt(r.units);
        row.cost += BigInt(r.charge);
        if (r.rebilled && clientCurrency !== null) row.charged = (row.charged ?? 0n) + BigInt(r.client_charge);
        rows.set(key, row);
      }
      return {
        rows: [...rows.values()].map((r) => ({
          subAccountId: r.subAccountId,
          period: r.period,
          kind: r.kind,
          units: Number(r.units),
          cost: money(r.cost, USD),
          charged: r.charged === null || clientCurrency === null ? null : money(r.charged, clientCurrency),
        })),
      };
    },
  });

  const summary = defineTool({
    name: 'wallet.usage.summary',
    title: 'Sum usage and charges',
    description:
      "Sums usage and its charges over a range of UTC days (13 months at most), by Sub-account, by kind of usage (texts, calls, email, ai, numbers, other) or by month (YYYY-MM): units, our charge (Account staff only) and the client's charge when rebilled. Use it to see where spend goes; use wallet.usage.list for the events themselves.",
    input: z.object({ from: LocalDate, to: LocalDate, subAccountId: Id.optional(), by: z.enum(SUMMARY_BY) }),
    output: z.object({
      by: z.enum(SUMMARY_BY),
      from: LocalDate,
      to: LocalDate,
      rows: z.array(z.object({ key: z.string(), units: z.string(), charge: Money.nullable(), clientCharge: Money.nullable() })),
      total: Money.nullable(),
    }),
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
    examples: [{ from: '2026-11-01', to: '2026-11-30', by: 'sub-account' }],
    handler: async (input, context) => {
      const f = await usageFilter(deps, context, input);
      if (input.to >= addMonths(input.from, SUMMARY_MONTHS)) {
        throw invalid('to', `A summary covers ${SUMMARY_MONTHS} months at most: end the range before ${addMonths(input.from, SUMMARY_MONTHS)}.`);
      }
      const ours = context.tenant.subAccountId === null;
      const clientCurrency = await rebillingCurrency(deps.migrator, context.tenant.accountId);
      const found = await deps.migrator.query<{ sub_account_id: string; period: string; item: string; units: string; charge: string; client_charge: string; rebilled: boolean }>(MARGIN_SQL, [
        context.tenant.accountId,
        f.subs,
        input.from,
        input.to,
        'YYYY-MM',
      ]);
      const rows = new Map<string, { units: bigint; charge: bigint; clientCharge: bigint | null }>();
      let total = 0n;
      for (const r of found.rows) {
        const key = input.by === 'sub-account' ? r.sub_account_id : input.by === 'month' ? r.period : (kindOf(r.item) ?? 'other');
        const row = rows.get(key) ?? { units: 0n, charge: 0n, clientCharge: null };
        row.units += BigInt(r.units);
        row.charge += BigInt(r.charge);
        total += BigInt(r.charge);
        if (r.rebilled && clientCurrency !== null) row.clientCharge = (row.clientCharge ?? 0n) + BigInt(r.client_charge);
        rows.set(key, row);
      }
      const ourOrder = await readsOurs(context);
      const by = (r: { charge: bigint; clientCharge: bigint | null }) => (ourOrder ? r.charge : (r.clientCharge ?? 0n));
      const sorted = [...rows.entries()].sort(([ka, a], [kb, b]) => (input.by === 'month' ? (ka < kb ? -1 : 1) : by(a) !== by(b) ? (by(a) > by(b) ? -1 : 1) : ka < kb ? -1 : 1));
      return {
        by: input.by,
        from: input.from,
        to: input.to,
        rows: sorted.map(([key, r]) => ({
          key,
          units: r.units.toString(),
          charge: ours ? money(r.charge, USD) : null,
          clientCharge: r.clientCharge === null || clientCurrency === null ? null : money(r.clientCharge, clientCurrency),
        })),
        total: ours ? money(total, USD) : null,
      };
    },
  });

  const exportUsage = defineTool({
    name: 'wallet.usage.export',
    title: 'Export usage and charges',
    description:
      "Exports usage events and their charges as a CSV, with wallet.usage.list's filters and rules (every match, not one page): the file comes back in the answer (fileName, csv) for the person who asked, at Account scope and in a Sub-account alike. Every export is a disclosure, so an internal agent waits for a person's approval.",
    input: z.object({ subAccountId: Id.optional(), item: z.string().optional(), from: LocalDate.optional(), to: LocalDate.optional() }),
    output: ExportJob.extend({ fileName: z.string(), csv: z.string() }),
    scope: 'either',
    tables: ['wallet.usage_export'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure; it cannot be taken back.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'export' },
    principals: PRINCIPALS,
    sensitive: { kind: 'bulk-export' },
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (input, context) => {
      const f = await usageFilter(deps, context, input);
      const ours = context.tenant.subAccountId === null;
      const clientCurrency = await rebillingCurrency(deps.migrator, context.tenant.accountId);
      const rows = (await usageRows(deps, context.tenant.accountId, f)).map((r) => usageOut(r, ours, clientCurrency));
      const header = ['id', 'subAccountId', 'opId', 'item', 'direction', 'units', 'unitsOut', 'priceVersion', 'outcome', 'charge', 'clientCharge', 'currency', 'clientCurrency', 'providerRef', 'happenedAt'];
      const lines: unknown[][] = [header];
      for (const u of rows) {
        lines.push(
          [u.id, u.subAccountId, u.opId, u.item, u.direction, u.units, u.unitsOut, u.priceVersion, u.outcome, u.charge?.amountMicros ?? null, u.clientCharge?.amountMicros ?? null, u.charge?.currency ?? null, u.clientCharge?.currency ?? null, u.providerRef, u.happenedAt],
        );
      }
      const id = uuidv7(deps.now());
      const p = principalOf(context);
      const sub = input.subAccountId ?? context.tenant.subAccountId;
      const csv = toCsv(lines);
      await dbOf(context).query(
        `insert into wallet.usage_export (account_id, id, sub_account_id, from_day, to_day, row_count, csv, principal_kind, principal_id, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [context.tenant.accountId, id, sub, input.from ?? null, input.to ?? null, rows.length, csv, p.kind, p.id, new Date(deps.now())],
      );
      context.activity.change({
        recordKind: 'wallet-usage-export',
        recordId: id,
        before: null,
        after: { subAccountId: sub, item: input.item ?? null, from: input.from ?? null, to: input.to ?? null, count: rows.length },
        versionBefore: null,
        versionAfter: 1,
      });
      const range = input.from !== undefined || input.to !== undefined ? `-${input.from ?? 'start'}-to-${input.to ?? 'now'}` : `-${new Date(deps.now()).toISOString().slice(0, 10)}`;
      return { id, status: 'finished' as const, count: rows.length, fileId: null, fileName: `usage${range}.csv`, csv };
    },
  });

  const reversal = defineTool({
    name: 'wallet.reversals.create',
    title: 'Reverse charges we caused',
    description:
      "An Operator, with the Account's approval for the case, asks for charges our fault caused to be reversed back to the Account row, as a new entry. The request is recorded at once and the Wallet applies it within seconds: status says requested, applied or failed (with why), as wallet.reversals.get reads and wallet.usage.list shows on each usage event. An Owner asks support for one.",
    input: z.object({ accountId: Id, usageIds: z.array(Id).min(1), reason: z.string().trim().min(1) }),
    output: z.object({ id: Id, amount: Money, usageIds: z.array(Id), status: Reversal.shape.status, failure: z.string().nullable() }),
    scope: 'either',
    tables: ['wallet.reversal_request', 'wallet.reversal_usage'],
    actionClass: 'compensatable',
    undo: { none: 'A reversal is a correction; it is not undone.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'edit' },
    principals: WITH_OPERATORS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ accountId: EXAMPLE_ID, usageIds: [EXAMPLE_ID], reason: 'Sent twice by a bug' }],
    handler: async (input, context) => {
      requireOperator(context, 'reverse a charge');
      if (input.accountId !== context.tenant.accountId) throw notFound();
      const unique = [...new Set(input.usageIds)].sort();
      const answer = (r: { id: string; amount: string; usage_ids: string[]; state: ReversalState; failure: string | null }) => ({ id: r.id, amount: money(r.amount, USD), usageIds: [...r.usage_ids].sort(), status: r.state, failure: r.failure });
      const held = (
        await deps.migrator.query<RequestRow>(
          `select distinct ${REQUEST_COLUMNS} from wallet.reversal_request r join wallet.reversal_usage h on h.account_id = r.account_id and h.request_id = r.id
            where h.account_id = $1 and h.usage_id = any($2::uuid[])`,
          [input.accountId, unique],
        )
      ).rows;
      const [same] = held;
      if (held.length === 1 && same !== undefined && sameSet(same.usage_ids, unique) && same.reason === input.reason) {
        context.activity.keep();
        return answer(same);
      }
      if (held.length > 0) throw invalid('usageIds', `A reversal of ${held.length === 1 ? 'some of these usage events' : 'these usage events'} was already asked for (${held.map((r) => `${r.id}, ${r.state}`).join('; ')}).`);
      const id = uuidv7(deps.now());
      let asked: string;
      try {
        const r = await dbOf(context).query<{ total: string }>('select wallet.reversal_ask($1, $2::uuid[], $3)::text as total', [id, unique, input.reason]);
        asked = r.rows[0]?.total ?? '0';
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === '22000' || code === '23505') throw invalid('usageIds', error instanceof Error ? error.message : String(error));
        throw error;
      }
      const total = BigInt(asked);
      context.activity.change({ recordKind: 'wallet-reversal', recordId: id, before: null, after: { amount: money(total, USD), usageIds: unique, reason: input.reason, status: 'requested' }, versionBefore: null, versionAfter: 1 });
      return answer({ id, amount: total.toString(), usage_ids: unique, state: 'requested', failure: null });
    },
  });

  const reversalGet = defineTool({
    name: 'wallet.reversals.get',
    title: 'Get a service reversal',
    description:
      'Reads a service reversal asked for with wallet.reversals.create: its amount, usage events and reason, and its status: requested until the Wallet applies it, within seconds, then applied, or failed with why. For Operators and Account staff.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, amount: Money, usageIds: z.array(Id), reason: z.string(), status: Reversal.shape.status, failure: z.string().nullable(), askedAt: Instant, answeredAt: Instant.nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: WITH_OPERATORS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const inSub = context.tenant.subAccountId;
      if (inSub !== null && context.tenant.principal.kind !== 'operator') throw notFound();
      const r = (await deps.migrator.query<RequestRow>(`select ${REQUEST_COLUMNS} from wallet.reversal_request r where r.account_id = $1 and r.id = $2`, [context.tenant.accountId, input.id])).rows[0];
      if (r === undefined || (r.sub_account_id === null ? inSub !== null : !(await reach(context)).includes(r.sub_account_id))) throw notFound();
      return {
        id: r.id,
        amount: money(r.amount, USD),
        usageIds: [...r.usage_ids].sort(),
        reason: r.reason,
        status: r.state,
        failure: r.failure,
        askedAt: r.created_at.toISOString(),
        answeredAt: r.answered_at?.toISOString() ?? null,
      };
    },
  });

  const reconciliation = defineTool({
    name: 'wallet.reconciliation.list',
    title: 'List the reconciliation with providers',
    description: 'Operators only: the daily reconciliation of our usage against each provider, with ids and amounts and never message text or Contact details. Customers never see it.',
    input: PageInput.extend({ day: LocalDate.optional(), open: z.boolean().optional() }),
    output: page('items', ReconciliationItem),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'operations', action: 'view' },
    principals: WITH_OPERATORS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (input, context) => {
      requireOperator(context, 'read the reconciliation with providers');
      const open = await deps.migrator.query<{ provider: string; provider_ref: string; day: string; reason: string; created_at: Date; usage_id: string | null; amount: string | null }>(
        `select o.provider, o.provider_ref, to_char(o.day, 'YYYY-MM-DD') as day, o.reason, o.created_at, u.id as usage_id,
                -- What the usage charged, as a reversal reads it.
                (select sum(case when l.kind = 'credit' then -l.amount else l.amount end) from wallet.line l where l.sub_account_id = u.sub_account_id and l.op_id = u.op_id and l.ledger = 'USD' and l.kind in ('settle', 'charge', 'credit'))::text as amount
           from wallet.reconciliation_open o
           left join wallet.usage_event u on u.provider = o.provider and u.provider_ref = o.provider_ref
          where ($1::date is null or o.day = $1::date) order by o.day, o.provider, o.provider_ref`,
        [input.day ?? null],
      );
      const items: z.input<typeof ReconciliationItem>[] = open.rows.map((o) => ({
        id: derivedId('wallet-reconciliation', o.provider, o.provider_ref),
        day: o.day,
        provider: o.provider,
        kind: o.reason === 'unattributed' ? 'unattributed' : 'missing',
        usageId: o.usage_id,
        providerRef: o.provider_ref,
        amount: money(BigInt(o.amount ?? '0'), USD),
        providerStatus: null,
        openSince: o.created_at.toISOString(),
      }));
      const below = await deps.migrator.query<{ provider: string; provider_ref: string; day: string; usage_id: string | null; shortfall: string; first_seen: Date }>(
        `select provider, provider_ref, to_char(day, 'YYYY-MM-DD') as day, usage_id, shortfall::text, first_seen from wallet.loss_check
          where shortfall > 0 and ($1::date is null or day = $1::date) order by day, provider, provider_ref`,
        [input.day ?? null],
      );
      for (const b of below.rows) {
        items.push({
          id: derivedId('wallet-loss-check', b.provider, b.provider_ref, b.day),
          day: b.day,
          provider: b.provider,
          kind: 'below-cost',
          usageId: b.usage_id,
          providerRef: b.provider_ref,
          amount: money(b.shortfall, USD),
          providerStatus: null,
          openSince: b.first_seen.toISOString(),
        });
      }
      if (input.open !== true) {
        const adjusted = await deps.migrator.query<{ provider: string; day: string; adjust: string }>(
          `select provider, to_char(day, 'YYYY-MM-DD') as day, adjust::text from wallet.reconciled_day
            where adjust <> 0 and right(provider, 5) <> ':fees' and ($1::date is null or day = $1::date) order by day, provider`,
          [input.day ?? null],
        );
        for (const t of adjusted.rows) {
          items.push({
            id: derivedId('wallet-reconciliation-adjust', t.provider, t.day),
            day: t.day,
            provider: t.provider,
            kind: 'cost-adjust',
            usageId: null,
            providerRef: null,
            amount: money(t.adjust, USD),
            providerStatus: null,
            openSince: null,
          });
        }
      }
      const key = inputKey('wallet.reconciliation.list', input);
      const from = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      return { items: items.slice(from, from + limit), cursor: from + limit < items.length ? writeCursor(from + limit, key) : null };
    },
  });

  return [list, summary, margin, exportUsage, reversal, reversalGet, reconciliation];
}
