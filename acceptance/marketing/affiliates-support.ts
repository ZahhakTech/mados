// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/money.ts';
import { P as PAY, draft, monthly, oneTime, payAsVisitor, paymentAccount, product, send } from '../_support/payments.ts';
import { ADMIN, OWNER, done, poll, rest } from '../_support/steps.ts';
import * as C from '../contracts/contacts.ts';
import type { In, z } from '../contracts/shared.ts';
import { DAY, M, SAM, now } from './helpers.ts';

export type Program = z.output<typeof M.AffiliateProgram>;
export type Affiliate = z.output<typeof M.Affiliate>;
export type Commission = z.output<typeof M.Commission>;

export const PROGRAM_TOOLS: readonly string[] = ['payments.products.create', 'affiliate-programs.create', 'affiliate-programs.get'];
export const AFFILIATE_TOOLS: readonly string[] = [...PROGRAM_TOOLS, 'contacts.create', 'affiliates.create', 'affiliates.get', 'affiliates.commissions.list'];
export const PAY_TOOLS: readonly string[] = [...AFFILIATE_TOOLS, 'affiliates.referrals.record', 'payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive', 'payments.invoices.create', 'payments.invoices.send', 'payments.invoices.pay', 'payments.invoices.pdf'];

let people = 0;

export async function person(h: Harness, expect: Expect, firstName: string) {
  const stamp = `${now(h).toString(36)}${++people}`;
  return done(expect, rest(h, OWNER), C.ContactCreate, { firstName, lastName: `Aff${stamp}`, email: `${firstName.toLowerCase()}.${stamp}@example.com`, phone: `+1555${String(1_000_000 + people).slice(-7)}` }, `adding ${firstName}`);
}

export async function coaching(h: Harness, expect: Expect) {
  return product(h, expect, { name: `coaching ${now(h).toString(36)}${++people}`, oneTime: usd(100), monthly: usd(100) });
}

export async function program(h: Harness, expect: Expect, percent = 20, extra: Partial<In<typeof M.AffiliateProgramCreate>> = {}) {
  const p = await coaching(h, expect);
  const made = await done(
    expect,
    rest(h, ADMIN),
    M.AffiliateProgramCreate,
    { name: `partners ${now(h).toString(36)}${++people}`, productIds: [p.id], commission: { type: 'percent', percent, per: 'sale' }, duration: { kind: 'months', months: 12 }, referralWindowDays: 30, ...extra },
    `a program paying ${percent}% on 'coaching'`,
  );
  return { program: made, product: p };
}

export async function affiliate(h: Harness, expect: Expect, programId: string, firstName: string, extra: Partial<In<typeof M.AffiliateCreate>> = {}) {
  const c = await person(h, expect, firstName);
  const a = await done(expect, rest(h, SAM), M.AffiliateCreate, { programId, contactId: c.id, ...extra }, `adding ${firstName} as an affiliate`);
  return { affiliate: a, contact: c };
}

export const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';

export const refOf = (a: { referralUrl: string }): string => new URL(a.referralUrl).pathname.split('/').filter(Boolean).at(-1) ?? '';

export async function referred(h: Harness, expect: Expect, a: { referralUrl: string }, contactId: string) {
  return done(expect, rest(h, SAM), M.ReferralRecord, { ref: refOf(a), contactId }, 'recording the referral');
}

export async function pays(h: Harness, expect: Expect, contactId: string, priceId: string) {
  await paymentAccount(h, expect);
  const d = await draft(h, expect, contactId, { lines: [{ priceId, quantity: 1 }] });
  const sent = await send(h, expect, d.id);
  const paid = await payAsVisitor(h, expect, sent.invoice);
  expect.equal(paid.invoice.status, 'paid', 'the invoice is paid');
  return paid.payment;
}

export { oneTime, monthly };

export async function commissionsOf(expect: Expect, d: Driver, affiliateId: string): Promise<Commission[]> {
  return (await done(expect, d, M.CommissionList, { affiliateId }, 'listing the commissions')).commissions;
}

export async function commissionsWhen(h: Harness, expect: Expect, affiliateId: string, until: (c: Commission[]) => boolean, what: string, d: Driver = rest(h, SAM)): Promise<Commission[]> {
  let last: Commission[] = [];
  try {
    return await poll(async () => {
      await h.engine?.settle();
      last = await commissionsOf(expect, d, affiliateId);
      return until(last) ? last : null;
    }, what, 30_000);
  } catch (error) {
    throw new Error(`${(error as Error).message}; commissions ${JSON.stringify(last.map((c) => ({ sale: c.amount.amountMicros, earned: c.commission.amountMicros, status: c.status, level: c.level })))}`);
  }
}

export async function waitingPasses(h: Harness, days = 30): Promise<void> {
  await h.clock.advance((days + 1) * DAY);
  await h.engine?.settle();
}

export { PAY };
