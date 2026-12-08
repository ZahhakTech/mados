// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, invalid, notFound, placeOf, recordTool, rows, unseenIds, visibleRecord, type Place } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { firstNames } from '../deps.ts';
import { earn, latestReferral, takeEarners } from '../earn.ts';
import { CommissionOut, CommissionStatus, Money } from '../schemas.ts';
import { COMMISSION_KIND, MODULE, loadProgram, takeReferenced } from '../store.ts';
import { liveAffiliate } from './affiliates.ts';

export interface CommissionRow {
  id: string;
  affiliate_id: string;
  program_id: string;
  level: number;
  customer_contact_id: string | null;
  payment_id: string | null;
  sale_key: string;
  sale_micros: string;
  currency: string;
  rate: { bps: number } | { amountMicros: number; currency: string };
  commission_micros: string;
  reversed_micros: string;
  status: 'earned' | 'paid' | 'reversed' | 'void';
  earned_at: Date;
  payable_at: Date;
  reversed_at: Date | null;
  payout_id: string | null;
  description: string | null;
  affiliate_contact_id: string | null;
  affiliate_gone: boolean;
  version: string;
}

const COMMISSION = `SELECT id, affiliate_id, program_id, level, customer_contact_id, payment_id, sale_key, sale_micros::text AS sale_micros, currency, rate,
  commission_micros::text AS commission_micros, reversed_micros::text AS reversed_micros, status, earned_at, payable_at, reversed_at, payout_id, description, version::text AS version,
  (SELECT a.contact_id FROM affiliates a WHERE a.sub_account_id = affiliate_commissions.sub_account_id AND a.account_id = affiliate_commissions.account_id AND a.id = affiliate_commissions.affiliate_id) AS affiliate_contact_id,
  NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = affiliate_commissions.sub_account_id AND r.account_id = affiliate_commissions.account_id AND r.id = affiliate_commissions.affiliate_id AND r.deleted_at IS NULL) AS affiliate_gone
  FROM affiliate_commissions`;

export async function loadCommissions(db: ClientBase, place: Place, ids: readonly string[]): Promise<CommissionRow[]> {
  if (ids.length === 0) return [];
  return rows<CommissionRow>(db, `${COMMISSION} WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY earned_at, id`, [place.subAccountId, place.accountId, [...ids]]);
}

export function shownStatus(c: Pick<CommissionRow, 'status' | 'payable_at'> & { affiliate_gone?: boolean }, now: number): z.output<typeof CommissionStatus> {
  if (c.status !== 'earned') return c.status;
  if (c.affiliate_gone === true) return 'pending';
  return c.payable_at.getTime() <= now ? 'payable' : 'pending';
}

function stateOf(c: CommissionRow) {
  return {
    affiliateId: c.affiliate_id,
    programId: c.program_id,
    level: c.level,
    customerContactId: c.customer_contact_id,
    paymentId: c.payment_id,
    saleMicros: Number(c.sale_micros),
    currency: c.currency,
    commissionMicros: Number(c.commission_micros),
    reversedMicros: Number(c.reversed_micros),
    status: c.status,
    payoutId: c.payout_id,
  };
}

export const COMMISSION_SAVED = 'affiliates.commission.saved';

export function commissionSaved(context: ToolContext, after: CommissionRow, before: CommissionRow | null): void {
  changed(context, COMMISSION_KIND, after.id, before === null ? null : { value: stateOf(before), version: Number(before.version) }, { value: stateOf(after), version: Number(after.version) });
  commissionEvent(context, after, before === null);
}

export function commissionEvent(context: ToolContext, after: CommissionRow, made: boolean): void {
  context.activity.event({
    type: COMMISSION_SAVED,
    schemaVersion: 1,
    ...(after.customer_contact_id === null ? {} : { recordKind: 'contact', recordId: after.customer_contact_id }),
    data: {
      commissionId: after.id,
      made,
      affiliateId: after.affiliate_id,
      programId: after.program_id,
      affiliateContactId: after.affiliate_contact_id,
      level: after.level,
      saleKind: after.sale_key.startsWith('contact:') ? 'sign-up' : 'sale',
      customerContactId: after.customer_contact_id,
      paymentId: after.payment_id,
      currency: after.currency,
      saleMicros: Number(after.sale_micros),
      commissionMicros: Number(after.commission_micros),
      reversedMicros: Number(after.reversed_micros),
      status: after.status,
      earnedAt: after.earned_at.toISOString(),
      reversedAt: after.reversed_at?.toISOString() ?? null,
      payoutId: after.payout_id,
    },
  });
}

export const COMMISSION_REVERSED = 'affiliates.commission.reversed';

export function commissionReversed(context: ToolContext, after: CommissionRow, before: CommissionRow, at: Date): void {
  const commission = Number(after.commission_micros);
  const delta = Number(after.reversed_micros) - Number(before.reversed_micros);
  if (delta <= 0) return;
  const sale = Number(after.sale_micros);
  const saleLost = commission > 0 ? Math.round((sale * delta) / commission) : 0;
  context.activity.event({
    type: COMMISSION_REVERSED,
    schemaVersion: 1,
    data: {
      commissionId: after.id,
      affiliateId: after.affiliate_id,
      programId: after.program_id,
      affiliateContactId: after.affiliate_contact_id,
      level: after.level,
      currency: after.currency,
      saleMicros: -saleLost,
      commissionMicros: -delta,
      at: at.toISOString(),
    },
  });
}

export async function commissionsOut(context: ToolContext, found: readonly CommissionRow[], names: 'seen' | 'all'): Promise<z.input<typeof CommissionOut>[]> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const customers = [...new Set(found.map((c) => c.customer_contact_id).filter((id): id is string => id !== null))];
  const hidden = names === 'all' ? new Set<string>() : await unseenIds(context, place, customers);
  const shown = customers.filter((id) => !hidden.has(id));
  const first = await firstNames(db, place, shown);
  const now = context.now();
  return found.map((c) => ({
    id: c.id,
    affiliateId: c.affiliate_id,
    programId: c.program_id,
    level: c.level,
    customerFirstName: c.customer_contact_id === null ? null : (first.get(c.customer_contact_id) ?? null),
    amount: { amountMicros: Number(c.sale_micros), currency: c.currency },
    commission: { amountMicros: Number(c.commission_micros) - Number(c.reversed_micros), currency: c.currency },
    rate: 'bps' in c.rate ? { percent: c.rate.bps / 100 } : { amount: { amountMicros: c.rate.amountMicros, currency: c.rate.currency } },
    status: shownStatus(c, now),
    earnedAt: c.earned_at.toISOString(),
    payableAt: c.payable_at.toISOString(),
    paymentId: c.payment_id,
    payoutId: c.payout_id,
  }));
}

export async function listCommissions(db: ClientBase, place: Place, filter: { affiliateId?: string | undefined; programId?: string | undefined; affiliateIds?: readonly string[] }): Promise<CommissionRow[]> {
  return rows<CommissionRow>(
    db,
    `${COMMISSION} WHERE sub_account_id = $1 AND account_id = $2 AND ($3::uuid IS NULL OR affiliate_id = $3) AND ($4::uuid IS NULL OR program_id = $4) AND ($5::uuid[] IS NULL OR affiliate_id = ANY ($5::uuid[]))
     ORDER BY earned_at DESC, id DESC LIMIT 1000`,
    [place.subAccountId, place.accountId, filter.affiliateId ?? null, filter.programId ?? null, filter.affiliateIds ? [...filter.affiliateIds] : null],
  );
}

export function commissionTools(): AnyTool[] {
  const add = recordTool({
    name: 'affiliates.sales.add',
    title: 'Add a sale for an affiliate',
    description:
      "Adds a sale by hand, so the affiliate's commission is worked out under their program, with the recruiters above them earning their levels. Name the affiliate (affiliateId), or only the customer (contactId) to credit whoever referred them last. A paused or removed affiliate, a customer no one referred, an affiliate's own purchase, or a sale past the program's months earns nothing and is refused saying why. Answers the commission the affiliate earned.",
    input: z.object({ affiliateId: Id.optional(), amount: Money, contactId: Id.optional(), description: z.string().trim().max(500).optional() }),
    output: CommissionOut,
    tables: ['affiliate_commissions', 'affiliate_referrals'],
    actionClass: 'irreversible',
    undo: { none: 'A commission is money owed; correct it by a refund of the sale, never by undo.' },
    permission: { module: MODULE, action: 'edit' },
    examples: [{ affiliateId: EXAMPLE_ID, amount: { amountMicros: 100_000_000, currency: 'USD' } }, { contactId: EXAMPLE_ID, amount: { amountMicros: 100_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!Number.isSafeInteger(input.amount.amountMicros) || input.amount.amountMicros <= 0) throw invalid('amount', 'A sale is an amount more than zero.');
      if (input.contactId !== undefined) {
        await takeReferenced(db, place, { contacts: [input.contactId] });
        if ((await visibleRecord(context, place, input.contactId)).kind !== 'contact') throw notFound();
      }
      const at = new Date(context.now());
      let affiliateId = input.affiliateId ?? null;
      if (affiliateId === null) {
        if (input.contactId === undefined) throw invalid('affiliateId', 'Name the affiliate (affiliateId), or the customer (contactId) whose referrer earns.');
        const referral = await latestReferral(db, place, input.contactId, at);
        if (referral === null) throw invalid('contactId', 'No affiliate referred this Contact within their program\'s referral window.');
        affiliateId = referral.affiliate_id;
      }
      await takeEarners(db, place, affiliateId);
      const affiliate = await liveAffiliate(context, affiliateId);
      if (affiliate.status === 'paused') throw invalid('affiliateId', 'This affiliate is paused: a sale earns them nothing until they are active again.');
      if (affiliate.status === 'removed') throw invalid('affiliateId', 'This affiliate was removed: a sale earns them nothing.');
      const program = await loadProgram(db, place, affiliate.program_id);
      if (!program || program.deleted_at !== null) throw invalid('affiliateId', "This affiliate's program was deleted: a sale earns nothing.");
      if (input.contactId !== undefined && input.contactId === affiliate.contact_id) throw invalid('contactId', 'An affiliate earns nothing on their own purchase.');
      const made = await earn(
        db,
        place,
        {
          key: `manual:${context.operationId ?? `${affiliate.id}:${at.getTime()}`}`,
          kind: 'sale',
          paymentId: null,
          customerContactId: input.contactId ?? null,
          saleMicros: input.amount.amountMicros,
          currency: input.amount.currency,
          productIds: null,
          couponCode: null,
          at,
          description: input.description ?? null,
        },
        affiliate.id,
      );
      const own = made.find((e) => e.level === 1);
      if (!own) {
        if (program.commission.per === 'contact') throw invalid('affiliateId', 'This program pays per new Contact, not per sale.');
        if (program.commission.type === 'fixed' && program.commission.currency !== input.amount.currency) throw invalid('amount', `This program pays in ${program.commission.currency}; the sale is in ${input.amount.currency}.`);
        throw invalid('contactId', "This customer's commissions have ended under the program's terms.");
      }
      const saved = await loadCommissions(db, place, made.filter((e) => e.made).map((e) => e.id));
      for (const c of saved) commissionSaved(context, c, null);
      const [mine] = await loadCommissions(db, place, [own.id]);
      if (!mine) throw new Error(`commission ${own.id} vanished as it was made`);
      const [out] = await commissionsOut(context, [mine], 'seen');
      if (!out) throw new Error(`commission ${own.id} has no answer`);
      return out;
    },
  });

  const list = recordTool({
    name: 'affiliates.commissions.list',
    title: 'List commissions',
    description: "Commissions, newest first: one affiliate's (affiliateId) or one program's (programId), and by status (pending until the waiting period ends, payable, paid, reversed). Each shows the sale, the commission left after any reversal, the rate it was earned at, and the customer's first name.",
    input: z.object({ affiliateId: Id.optional(), programId: Id.optional(), status: CommissionStatus.optional() }),
    output: z.object({ commissions: z.array(CommissionOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { affiliateId: EXAMPLE_ID, status: 'payable' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.affiliateId !== undefined) await liveAffiliate(context, input.affiliateId);
      const found = await listCommissions(db, place, { affiliateId: input.affiliateId, programId: input.programId });
      const now = context.now();
      const shown = input.status === undefined ? found : found.filter((c) => shownStatus(c, now) === input.status);
      return { commissions: await commissionsOut(context, shown, 'seen') };
    },
  });

  return [add, list];
}
