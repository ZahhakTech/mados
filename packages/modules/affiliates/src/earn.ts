// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { MOVED_SINCE, holdRecords, one, rows, standardValues, type Place } from '@mados/record-core';
import { monthsAfter } from '@mados/shared/local-time';
import { share } from '@mados/shared/money';
import { uuidv7 } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { AffiliateRow, ProgramRow } from './store.ts';

const DAY = 86_400_000;

export const emailHash = (email: string) => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export const SIGN_UP_SLACK_MS = 3_600_000;

export interface Sale {
  key: string;
  kind: 'sale' | 'sign-up';
  paymentId: string | null;
  customerContactId: string | null;
  saleMicros: number;
  currency: string;
  productIds: readonly string[] | null;
  couponCode: string | null;
  at: Date;
  description: string | null;
}

export interface Earned {
  id: string;
  affiliateId: string;
  level: number;
  commissionMicros: number;
  made: boolean;
}

interface AffiliateWithProgram extends AffiliateRow {
  program: ProgramRow;
}

const AFFILIATE_PROGRAM = `SELECT a.id, a.program_id, a.contact_id, a.ref_token, a.coupon, a.parent_affiliate_id, a.status, a.payout_email, a.version::text AS version, a.created_at, a.deleted_at,
  to_jsonb(p.*) AS program FROM affiliates a JOIN affiliate_programs p ON p.sub_account_id = a.sub_account_id AND p.account_id = a.account_id AND p.id = a.program_id`;

function programOf(raw: Record<string, unknown>): ProgramRow {
  return {
    id: String(raw['id']),
    name: String(raw['name']),
    product_ids: (raw['product_ids'] as string[] | null) ?? [],
    offer_ids: (raw['offer_ids'] as string[] | null) ?? [],
    commission: raw['commission'] as ProgramRow['commission'],
    duration: raw['duration'] as ProgramRow['duration'],
    referral_window_days: Number(raw['referral_window_days']),
    landing_url: (raw['landing_url'] as string | null) ?? null,
    waiting_days: Number(raw['waiting_days']),
    levels: (raw['levels'] as ProgramRow['levels'] | null) ?? [],
    rate_steps: (raw['rate_steps'] as ProgramRow['rate_steps'] | null) ?? [],
    version: String(raw['version']),
    created_at: new Date(typeof raw['created_at'] === 'string' ? raw['created_at'] : 0),
    deleted_at: typeof raw['deleted_at'] === 'string' ? new Date(raw['deleted_at']) : null,
  };
}

async function withProgram(db: ClientBase, place: Place, where: string, params: unknown[], options: { trash?: boolean } = {}): Promise<AffiliateWithProgram[]> {
  const live = options.trash === true
    ? 'EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = a.sub_account_id AND r.account_id = a.account_id AND r.id = a.id)'
    : 'a.deleted_at IS NULL';
  const found = await rows<AffiliateRow & { program: Record<string, unknown> }>(db, `${AFFILIATE_PROGRAM} WHERE a.sub_account_id = $1 AND a.account_id = $2 AND ${live} AND ${where}`, [place.subAccountId, place.accountId, ...params]);
  return found.map((r) => ({ ...r, program: programOf(r.program) }));
}

export async function latestReferral(db: ClientBase, place: Place, contactId: string, at: Date): Promise<{ affiliate_id: string; at: Date } | null> {
  const values = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId);
  const email = typeof values?.['email'] === 'string' && values['email'] !== '' ? values['email'] : null;
  const made = await one<{ created_at: Date }>(db, 'SELECT created_at FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, contactId]);
  const row = await one<{ affiliate_id: string; at: Date }>(
    db,
    `SELECT affiliate_id, at FROM affiliate_referrals
      WHERE sub_account_id = $1 AND account_id = $2 AND at <= $4 AND expires_at > $4 AND NOT self_referral
        AND (contact_id = $3 OR (contact_id IS NULL AND $5::text IS NOT NULL AND email_hash = $5 AND $6::timestamptz >= at - make_interval(secs => $7)))
      ORDER BY (source = 'link' AND email_hash IS NOT NULL), CASE WHEN source = 'link' AND email_hash IS NOT NULL THEN at END, at DESC, id DESC LIMIT 1`,
    [place.subAccountId, place.accountId, contactId, at, email === null ? null : emailHash(email), made?.created_at ?? null, SIGN_UP_SLACK_MS / 1000],
  );
  return row ?? null;
}

async function creditedAffiliate(db: ClientBase, place: Place, sale: Sale): Promise<AffiliateWithProgram | null> {
  const candidates: { affiliate: AffiliateWithProgram; at: number }[] = [];
  if (sale.couponCode !== null && sale.couponCode.trim() !== '') {
    const byCoupon = (await withProgram(db, place, "lower(a.coupon) = lower($3) AND a.status = 'active' AND p.deleted_at IS NULL", [sale.couponCode.trim()]))[0];
    if (byCoupon) candidates.push({ affiliate: byCoupon, at: sale.at.getTime() });
  }
  if (sale.customerContactId !== null) {
    const referral = await latestReferral(db, place, sale.customerContactId, sale.at);
    if (referral) {
      const byLink = (await withProgram(db, place, "a.id = $3 AND a.status = 'active' AND p.deleted_at IS NULL", [referral.affiliate_id]))[0];
      if (byLink) candidates.push({ affiliate: byLink, at: referral.at.getTime() });
    }
  }
  candidates.sort((a, b) => b.at - a.at);
  if (candidates[0]) return candidates[0].affiliate;
  if (sale.customerContactId === null) return null;
  const earlier = await one<{ affiliate_id: string }>(
    db,
    `SELECT c.affiliate_id FROM affiliate_commissions c
       JOIN affiliate_programs p ON p.sub_account_id = c.sub_account_id AND p.account_id = c.account_id AND p.id = c.program_id
      WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.customer_contact_id = $3 AND c.level = 1 AND c.sale_key <> $4 AND c.sale_key NOT LIKE 'contact:%'
        AND c.earned_at <= $5 AND p.duration->>'kind' IN ('months', 'lifetime')
      ORDER BY c.earned_at DESC, c.id DESC LIMIT 1`,
    [place.subAccountId, place.accountId, sale.customerContactId, sale.key, sale.at],
  );
  if (!earlier) return null;
  return (await withProgram(db, place, "a.id = $3 AND a.status = 'active' AND p.deleted_at IS NULL", [earlier.affiliate_id]))[0] ?? null;
}

async function programPays(db: ClientBase, place: Place, affiliate: AffiliateWithProgram, sale: Sale): Promise<boolean> {
  const p = affiliate.program;
  if (sale.kind === 'sign-up') return p.commission.per === 'contact' && p.commission.type === 'fixed';
  if (p.commission.per === 'contact') return false;
  if (sale.productIds !== null && p.product_ids.length > 0 && !sale.productIds.some((id) => p.product_ids.includes(id))) return false;
  if (sale.customerContactId === null || p.duration.kind === 'lifetime') return true;
  const first = await one<{ at: Date | null }>(
    db,
    "SELECT min(earned_at) AS at FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND program_id = $3 AND customer_contact_id = $4 AND level = 1 AND sale_key <> $5 AND sale_key NOT LIKE 'contact:%'",
    [place.subAccountId, place.accountId, p.id, sale.customerContactId, sale.key],
  );
  if (!first?.at) return true;
  if (p.duration.kind !== 'months') return false;
  return sale.at.getTime() < monthsAfter(first.at.getTime(), p.duration.months);
}

async function rateOf(db: ClientBase, place: Place, affiliate: AffiliateWithProgram): Promise<{ bps: number } | { amountMicros: number; currency: string }> {
  const c = affiliate.program.commission;
  if (c.type === 'fixed') return { amountMicros: c.amountMicros, currency: c.currency };
  if (affiliate.program.rate_steps.length === 0) return { bps: c.bps };
  const sales = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND affiliate_id = $3 AND level = 1 AND status <> 'reversed'", [place.subAccountId, place.accountId, affiliate.id]);
  const passed = affiliate.program.rate_steps.filter((s) => (sales?.n ?? 0) >= s.afterSales);
  return { bps: passed.at(-1)?.bps ?? c.bps };
}

async function insertCommission(db: ClientBase, place: Place, affiliate: AffiliateWithProgram, level: number, sale: Sale, rate: object, commissionMicros: number): Promise<Earned> {
  const id = uuidv7();
  const payableAt = new Date(sale.at.getTime() + affiliate.program.waiting_days * DAY);
  const made = await one<{ id: string }>(
    db,
    `INSERT INTO affiliate_commissions (sub_account_id, account_id, id, affiliate_id, program_id, level, customer_contact_id, payment_id, sale_key, sale_micros, currency, rate, commission_micros, status, earned_at, payable_at, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'earned', $14, $15, $16)
     ON CONFLICT (sub_account_id, sale_key, level) DO NOTHING RETURNING id`,
    [place.subAccountId, place.accountId, id, affiliate.id, affiliate.program.id, level, sale.customerContactId, sale.paymentId, sale.key, sale.saleMicros, sale.currency, JSON.stringify(rate), commissionMicros, sale.at, payableAt, sale.description],
  );
  if (made) return { id, affiliateId: affiliate.id, level, commissionMicros, made: true };
  const was = await one<{ id: string; affiliate_id: string; commission_micros: string }>(db, 'SELECT id, affiliate_id, commission_micros::text AS commission_micros FROM affiliate_commissions WHERE sub_account_id = $1 AND sale_key = $2 AND level = $3', [place.subAccountId, sale.key, level]);
  return { id: was?.id ?? id, affiliateId: was?.affiliate_id ?? affiliate.id, level, commissionMicros: Number(was?.commission_micros ?? 0), made: false };
}

export async function takeEarners(db: ClientBase, place: Place, affiliateId: string): Promise<string[]> {
  const chain = await earnersOf(db, place, affiliateId);
  await holdRecords(db, place, chain);
  await db.query('SELECT 1 FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, affiliateId]);
  return chain;
}

async function earnersOf(db: ClientBase, place: Place, affiliateId: string): Promise<string[]> {
  const chain = await rows<{ id: string }>(
    db,
    `WITH RECURSIVE up(id, depth) AS (
       SELECT id, 0 FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3
       UNION ALL
       SELECT a.parent_affiliate_id, up.depth + 1 FROM affiliates a JOIN up ON a.id = up.id
        WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.parent_affiliate_id IS NOT NULL AND up.depth < 10
     ) SELECT DISTINCT id FROM up`,
    [place.subAccountId, place.accountId, affiliateId],
  );
  return chain.map((r) => r.id);
}

export async function takeCredited(db: ClientBase, place: Place, sale: Sale): Promise<string | null | typeof MOVED_SINCE> {
  const credited = await creditedAffiliate(db, place, sale);
  if (!credited) return (await creditedAffiliate(db, place, sale)) === null ? null : MOVED_SINCE;
  const chain = new Set(await takeEarners(db, place, credited.id));
  if ((await creditedAffiliate(db, place, sale))?.id !== credited.id) return MOVED_SINCE;
  return (await earnersOf(db, place, credited.id)).every((id) => chain.has(id)) ? credited.id : MOVED_SINCE;
}

async function earnedBefore(db: ClientBase, place: Place, saleKey: string): Promise<Earned[]> {
  const found = await rows<{ id: string; affiliate_id: string; level: number; commission_micros: string }>(
    db,
    'SELECT id, affiliate_id, level, commission_micros::text AS commission_micros FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND sale_key = $3 ORDER BY level, id',
    [place.subAccountId, place.accountId, saleKey],
  );
  return found.map((c) => ({ id: c.id, affiliateId: c.affiliate_id, level: c.level, commissionMicros: Number(c.commission_micros), made: false }));
}

export async function earn(db: ClientBase, place: Place, sale: Sale, named: string): Promise<Earned[]> {
  const credited = (await withProgram(db, place, 'a.id = $3', [named]))[0];
  if (!credited) return [];
  await takeEarners(db, place, credited.id);
  const before = await earnedBefore(db, place, sale.key);
  if (before.length > 0) return before;
  const affiliate = (await withProgram(db, place, 'a.id = $3', [credited.id]))[0];
  if (!affiliate || affiliate.status !== 'active' || affiliate.program.deleted_at !== null) return [];
  if (sale.customerContactId !== null && affiliate.contact_id === sale.customerContactId) return [];
  if (sale.customerContactId !== null && sale.couponCode !== null && affiliate.coupon !== null && affiliate.coupon.toLowerCase() === sale.couponCode.trim().toLowerCase()) {
    await db.query(
      `INSERT INTO affiliate_referrals (sub_account_id, account_id, id, affiliate_id, contact_id, source, at, expires_at)
       SELECT $1, $2, $3, $4, $5, 'coupon', $6, $6::timestamptz + make_interval(days => $7)
        WHERE NOT EXISTS (SELECT 1 FROM affiliate_referrals WHERE sub_account_id = $1 AND account_id = $2 AND affiliate_id = $4 AND contact_id = $5 AND source = 'coupon' AND at = $6)`,
      [place.subAccountId, place.accountId, uuidv7(), affiliate.id, sale.customerContactId, sale.at, affiliate.program.referral_window_days],
    );
  }
  if (!(await programPays(db, place, affiliate, sale))) return [];
  const rate = await rateOf(db, place, affiliate);
  let first: number;
  if ('bps' in rate) first = share(sale.saleMicros, rate.bps, 10_000, sale.currency);
  else if (rate.currency === sale.currency) first = rate.amountMicros;
  else return [];
  const base = sale.kind === 'sign-up' ? first : sale.saleMicros;
  const own = await insertCommission(db, place, affiliate, 1, sale, rate, first);
  if (!own.made) return earnedBefore(db, place, sale.key);
  const out = [own];
  let child: AffiliateWithProgram = affiliate;
  for (const [n, level] of affiliate.program.levels.entries()) {
    if (child.parent_affiliate_id === null) break;
    const parent = (await withProgram(db, place, 'a.id = $3', [child.parent_affiliate_id], { trash: true }))[0];
    if (!parent) break;
    if (parent.status === 'active' && parent.contact_id !== sale.customerContactId) {
      out.push(await insertCommission(db, place, { ...parent, program: affiliate.program }, n + 2, sale, { bps: level.bps }, share(base, level.bps, 10_000, sale.currency)));
    }
    child = parent;
  }
  return out;
}

export async function reverse(db: ClientBase, place: Place, paymentId: string, lostMicros: number, now: Date): Promise<{ id: string; affiliateId: string; before: number; after: number; status: string }[]> {
  const found = await rows<{ id: string; affiliate_id: string; sale_micros: string; commission_micros: string; reversed_micros: string; status: string; currency: string; payout_id: string | null }>(
    db,
    `SELECT id, affiliate_id, sale_micros::text, commission_micros::text, reversed_micros::text, status, currency, payout_id FROM affiliate_commissions
      WHERE sub_account_id = $1 AND account_id = $2 AND payment_id = $3 ORDER BY id FOR UPDATE`,
    [place.subAccountId, place.accountId, paymentId],
  );
  const out: { id: string; affiliateId: string; before: number; after: number; status: string }[] = [];
  for (const c of found) {
    const sale = Number(c.sale_micros);
    const commission = Number(c.commission_micros);
    const target = sale <= 0 ? commission : Math.min(commission, share(commission, Math.min(lostMicros, sale), sale, c.currency));
    const before = Number(c.reversed_micros);
    if (target <= before) continue;
    const status = target >= commission && c.status === 'earned' && c.payout_id === null ? 'reversed' : c.status;
    await db.query('UPDATE affiliate_commissions SET reversed_micros = $4, status = $5, reversed_at = $6 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, c.id, target, status, now]);
    out.push({ id: c.id, affiliateId: c.affiliate_id, before, after: target, status });
  }
  return out;
}
