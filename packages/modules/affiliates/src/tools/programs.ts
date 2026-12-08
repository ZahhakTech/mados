// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, kept, notFound, one, placeOf, recordTool } from '@mados/record-core';
import { WEB_SCHEMES, safeUrl } from '@mados/shared';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { AffiliateProgram, CommissionInput, Duration, Level, RateStep } from '../schemas.ts';
import { MODULE, PROGRAM_KIND, changeProgram, insertProgram, listPrograms, loadProgram, programStateOf, type ProgramRow, type ProgramState, type StoredCommission, type StoredDuration } from '../store.ts';

export const PROGRAM_COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A program names its own Sub-account's products and Offers and pays its own Contacts." } as const;

interface Problem {
  path: string;
  message: string;
}

export function refuse(problems: readonly Problem[]): never {
  throw new ToolError({ code: 'invalid_input', message: problems.map((p) => p.message).join(' ') || 'Not valid.', fields: problems.map((p) => ({ path: p.path, message: p.message })) });
}

function bpsOf(percent: number, path: string, problems: Problem[]): number {
  if (percent > 100) problems.push({ path, message: `A percentage commission is at most 100%; ${percent}% is more.` });
  const bps = Math.round(percent * 100);
  if (Math.abs(bps - percent * 100) > 1e-6) problems.push({ path, message: 'A percentage has at most two decimals, such as 12.5.' });
  return bps;
}

const percentOf = (bps: number) => bps / 100;

const ProgramFields = {
  name: z.string().trim().min(1).max(200),
  productIds: z.array(Id).max(500),
  offerIds: z.array(Id).max(500),
  commission: CommissionInput,
  duration: Duration,
  referralWindowDays: z.number().int().min(1).max(365),
  landingUrl: z.string().max(2048).nullable(),
  waitingDays: z.number().int().min(0).max(365),
  levels: z.array(Level).max(9),
  rateSteps: z.array(RateStep).max(20),
};

type ProgramInput = { [K in keyof typeof ProgramFields]?: z.output<(typeof ProgramFields)[K]> | undefined };

function stateFrom(input: ProgramInput, before: ProgramState | null): ProgramState {
  const problems: Problem[] = [];
  let commission: StoredCommission;
  if (input.commission !== undefined) {
    const c = input.commission;
    const per = c.per ?? 'sale';
    if (c.type === 'percent') {
      if (c.percent === undefined) problems.push({ path: 'commission.percent', message: 'Give the percentage the program pays.' });
      commission = { type: 'percent', bps: bpsOf(c.percent ?? 0, 'commission.percent', problems), per };
    } else {
      if (c.amount === undefined || c.amount.amountMicros <= 0) problems.push({ path: 'commission.amount', message: 'Give the fixed amount the program pays, more than zero.' });
      commission = { type: 'fixed', amountMicros: c.amount?.amountMicros ?? 0, currency: c.amount?.currency ?? 'USD', per };
    }
  } else if (before) commission = before.commission;
  else {
    problems.push({ path: 'commission', message: 'Choose the commission: a percentage or a fixed amount.' });
    commission = { type: 'percent', bps: 0, per: 'sale' };
  }
  let duration: StoredDuration;
  if (input.duration !== undefined) {
    if (input.duration.kind === 'months') {
      if (input.duration.months === undefined) problems.push({ path: 'duration.months', message: 'Give how many months commissions last.' });
      duration = { kind: 'months', months: input.duration.months ?? 1 };
    } else duration = { kind: input.duration.kind };
  } else duration = before?.duration ?? { kind: 'lifetime' };
  let landingUrl = before?.landingUrl ?? null;
  if (input.landingUrl !== undefined) {
    if (input.landingUrl === null || input.landingUrl.trim() === '') landingUrl = null;
    else {
      const url = safeUrl(input.landingUrl, WEB_SCHEMES);
      if (url === null) problems.push({ path: 'landingUrl', message: 'The landing page is an http or https address.' });
      else landingUrl = url;
    }
  }
  const levels = input.levels !== undefined ? input.levels.map((l, n) => ({ bps: bpsOf(l.percent, `levels.${n}.percent`, problems) })) : (before?.levels ?? []);
  const rateSteps =
    input.rateSteps !== undefined
      ? [...input.rateSteps].sort((a, b) => a.afterSales - b.afterSales).map((s, n) => ({ afterSales: s.afterSales, bps: bpsOf(s.percent, `rateSteps.${n}.percent`, problems) }))
      : (before?.rateSteps ?? []);
  if (rateSteps.length > 0 && commission.type !== 'percent') problems.push({ path: 'rateSteps', message: 'Rates that rise after a number of sales need a percentage commission.' });
  if (commission.type === 'percent' && commission.per === 'contact') problems.push({ path: 'commission.per', message: 'A commission per new Contact is a fixed amount: a percentage needs a sale.' });
  const name = input.name ?? before?.name;
  if (name === undefined) problems.push({ path: 'name', message: 'Name the program.' });
  if (problems.length) refuse(problems);
  return {
    name: name ?? '',
    productIds: [...new Set(input.productIds ?? before?.productIds ?? [])],
    offerIds: [...new Set(input.offerIds ?? before?.offerIds ?? [])],
    commission,
    duration,
    referralWindowDays: input.referralWindowDays ?? before?.referralWindowDays ?? 30,
    landingUrl,
    waitingDays: input.waitingDays ?? before?.waitingDays ?? 30,
    levels,
    rateSteps,
    deletedAt: before?.deletedAt ?? null,
  };
}

export async function programOut(context: ToolContext, row: ProgramRow): Promise<z.input<typeof AffiliateProgram>> {
  const place = placeOf(context.tenant);
  const count = await one<{ n: number }>(dbOf(context), "SELECT count(*)::int AS n FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND program_id = $3 AND status <> 'removed'", [place.subAccountId, place.accountId, row.id]);
  const c = row.commission;
  return {
    id: row.id,
    name: row.name,
    productIds: row.product_ids,
    offerIds: row.offer_ids,
    commission: c.type === 'percent' ? { type: 'percent', percent: percentOf(c.bps), amount: null, per: c.per } : { type: 'fixed', percent: null, amount: { amountMicros: c.amountMicros, currency: c.currency }, per: c.per },
    duration: { kind: row.duration.kind, months: row.duration.kind === 'months' ? row.duration.months : null },
    referralWindowDays: row.referral_window_days,
    landingUrl: row.landing_url,
    waitingDays: row.waiting_days,
    levels: row.levels.map((l) => ({ percent: percentOf(l.bps) })),
    rateSteps: row.rate_steps.map((s) => ({ afterSales: s.afterSales, percent: percentOf(s.bps) })),
    affiliates: count?.n ?? 0,
    createdAt: row.created_at.toISOString(),
  };
}

export function programTools(): AnyTool[] {
  const create = recordTool({
    name: 'affiliate-programs.create',
    title: 'Set up an affiliate program',
    description:
      "Sets up an affiliate program: the products or Offers it pays on (none named pays on every sale), the commission as a percentage (at most 100%) or a fixed amount per sale or per new Contact, how long commissions last (the first payment, a number of months, or as long as the customer pays), the referral window, the landing page, the days a commission waits before it can be paid (longer than the refund window, 30 by default), shares paid to the recruiters above (levels) and rates that rise after a number of sales (rateSteps).",
    input: z.object({
      ...ProgramFields,
      productIds: ProgramFields.productIds.optional(),
      offerIds: ProgramFields.offerIds.optional(),
      duration: ProgramFields.duration.optional(),
      referralWindowDays: ProgramFields.referralWindowDays.optional(),
      landingUrl: z.string().max(2048).optional(),
      waitingDays: ProgramFields.waitingDays.optional(),
      levels: ProgramFields.levels.optional(),
      rateSteps: ProgramFields.rateSteps.optional(),
    }),
    output: AffiliateProgram,
    tables: ['affiliate_programs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: PROGRAM_COPY,
    examples: [{ name: 'Partners', productIds: [EXAMPLE_ID], commission: { type: 'percent', percent: 20 }, duration: { kind: 'months', months: 12 }, referralWindowDays: 30 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const state = stateFrom(input, null);
      const id = uuidv7();
      const row = await insertProgram(db, place, id, state, new Date(context.now()).toISOString());
      changed(context, PROGRAM_KIND, id, null, { value: state, version: Number(row.version) });
      return programOut(context, row);
    },
  });

  const update = recordTool({
    name: 'affiliate-programs.update',
    title: 'Change an affiliate program',
    description:
      "Changes an affiliate program's products, commission, duration, referral window, landing page, waiting period, levels or rising rates. Changes apply to new commissions only; earlier ones keep their rate. Undo puts it back.",
    input: z.object({
      id: Id,
      name: ProgramFields.name.optional(),
      productIds: ProgramFields.productIds.optional(),
      offerIds: ProgramFields.offerIds.optional(),
      commission: ProgramFields.commission.optional(),
      duration: ProgramFields.duration.optional(),
      referralWindowDays: ProgramFields.referralWindowDays.optional(),
      landingUrl: ProgramFields.landingUrl.optional(),
      waitingDays: ProgramFields.waitingDays.optional(),
      levels: ProgramFields.levels.optional(),
      rateSteps: ProgramFields.rateSteps.optional(),
    }),
    output: AffiliateProgram,
    tables: ['affiliate_programs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: PROGRAM_COPY,
    examples: [{ id: EXAMPLE_ID, commission: { type: 'percent', percent: 25 } }, { id: EXAMPLE_ID, levels: [{ percent: 5 }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadProgram(db, place, input.id, true);
      if (!row || row.deleted_at !== null) throw notFound();
      const before = programStateOf(row);
      const next = stateFrom(input, before);
      if (sameValue(next, before)) return kept(context, await programOut(context, row));
      await changeProgram(context, db, place, row, next, new Date(context.now()).toISOString());
      const fresh = await loadProgram(db, place, row.id);
      if (!fresh) throw new Error(`program ${row.id} vanished during the call`);
      return programOut(context, fresh);
    },
  });

  const remove = recordTool({
    name: 'affiliate-programs.delete',
    title: 'Delete an affiliate program',
    description: 'Deletes an affiliate program: its links and coupons credit nothing new, and the commissions its affiliates earned stay owed. Undo brings it back.',
    input: z.object({ id: Id }),
    output: AffiliateProgram,
    tables: ['affiliate_programs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: PROGRAM_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadProgram(db, place, input.id, true);
      if (!row || row.deleted_at !== null) throw notFound();
      const now = new Date(context.now()).toISOString();
      await changeProgram(context, db, place, row, { ...programStateOf(row), deletedAt: now }, now);
      const fresh = await loadProgram(db, place, row.id);
      if (!fresh) throw new Error(`program ${row.id} vanished during the call`);
      return programOut(context, fresh);
    },
  });

  const hold = recordTool({
    name: 'affiliate-programs.hold',
    title: 'Hold an affiliate program for enrollment',
    description: 'Use this to hold the affiliate program before a workflow step locks its enrolled Contact. Only the workflow runner uses it.',
    input: z.object({ id: Id }),
    output: z.object({}),
    tables: [],
    actionClass: 'read',
    principals: ['workflow'],
    permission: { module: MODULE, action: 'edit' },
    nestedIn: ['workflows.steps.run'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      await loadProgram(dbOf(context), placeOf(context.tenant), input.id, true);
      return {};
    },
  });

  const get = recordTool({
    name: 'affiliate-programs.get',
    title: 'Read an affiliate program',
    description: 'An affiliate program: its terms and how many affiliates it has.',
    input: z.object({ id: Id }),
    output: AffiliateProgram,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await loadProgram(dbOf(context), placeOf(context.tenant), input.id);
      if (!row || row.deleted_at !== null) throw notFound();
      return programOut(context, row);
    },
  });

  const list = recordTool({
    name: 'affiliate-programs.list',
    title: 'List affiliate programs',
    description: "The Sub-account's affiliate programs, newest first.",
    input: z.object({}),
    output: z.object({ programs: z.array(AffiliateProgram) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const found = await listPrograms(dbOf(context), placeOf(context.tenant));
      const programs = [];
      for (const row of found) programs.push(await programOut(context, row));
      return { programs };
    },
  });

  return [create, update, remove, get, list, hold];
}
