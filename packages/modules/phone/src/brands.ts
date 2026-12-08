// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withDetails } from '@mados/shared';
import type * as z from 'zod';
import type { BrandFacts } from './carrier.ts';
import { money } from './common.ts';
import type { Brand, BrandAction, BrandAppealCategory, BrandFeedback, BrandIdentity, BrandStatus, BrandType, PostalAddress } from './schemas.ts';
import type { Obj } from './store.ts';

export const CODE_HOURS = 24;
export const AUTHENTICATION_DAYS = 7;
export const SCORE_APPEAL_DAYS = 45;
export const IDENTITY_APPEAL_DAYS = 45;
export const appealWaiting = (d: Pick<BrandData, 'appeal'>): boolean => d.appeal?.status === 'requested';

type Feedback = z.output<typeof BrandFeedback>;

export interface BrandData {
  sendingBusinessId: string;
  type: BrandType;
  legalName: string;
  taxId: string | null;
  address: z.output<typeof PostalAddress> | null;
  website: string | null;
  contact: { name: string; email: string; phone: string; title?: string | undefined };
  entityType?: string;
  industry?: string;
  stock?: { exchange: string; ticker: string };
  status: BrandStatus;
  carrierGroup: 'standard' | 'light';
  feeMicros: number;
  ref: string | null;
  rejectionReason: string | null;
  rejectedField: string | null;
  identity?: z.output<typeof BrandIdentity> | null;
  trustScore?: number | null;
  russell3000?: boolean;
  scoredAt?: string | null;
  filedAt?: string;
  registryId?: string | null;
  feedback?: Feedback[];
  vetting?: { status: 'pending' | 'vetted' | 'failed' | 'declined'; requestedAt: string | null } | null;
  authentication?: { status: 'pending' | 'verified' | 'expired' | 'failed'; email: string | null; retries: number } | null;
  code?: { phone: string; sentAt: string | null; expiresAt: string | null; resends: number } | null;
  appeal?: { status: 'requested' | 'accepted' | 'declined'; category: string; filedAt: string; explanation: string; revet?: true } | null;
  request?: { kind: 'vet' | 'appeal' | 'delete'; status: 'with-support' | 'done' | 'declined'; reason: string | null; requestedAt: string; decidedAt: string | null } | null;
  before?: BrandStatus | null;
  asks?: { vettings: number; authentications: number; appeals: number; resubmissions: number };
  feeHold?: { reservationId: string | null; item: string; key: string } | null;
  feeCharged?: boolean;
}

export const brandDetails = (b: BrandData) => ({
  type: b.type,
  legalName: b.legalName,
  taxId: b.taxId,
  address: b.address,
  website: b.website,
  contact: b.contact,
  carrierGroup: b.carrierGroup,
  ...(b.entityType === undefined ? {} : { entityType: b.entityType }),
  ...(b.industry === undefined ? {} : { industry: b.industry }),
  ...(b.stock === undefined ? {} : { stock: b.stock }),
});

const DAILY_BY_SCORE: readonly (readonly [number, number])[] = [
  [75, 200_000],
  [50, 40_000],
  [25, 10_000],
  [1, 2_000],
];

export function limitsOf(type: BrandType, score: number | null, russell3000 = false): z.output<typeof Brand>['limits'] {
  if (type === 'sole-proprietor') return { perDay: 1_000, campaigns: 'One sole proprietor campaign, texting from one number.' };
  if (type === 'low-volume') return { perDay: russell3000 ? 200_000 : 2_000, campaigns: "Eligible for low-volume mixed campaigns, under about 6,000 texts a day in all; the carriers' list of use cases for the brand says which others." };
  const tier = score === null ? undefined : DAILY_BY_SCORE.find(([least]) => score >= least);
  return { perDay: tier?.[1] ?? null, campaigns: "Campaigns of the use cases the carriers list for the brand." };
}

const FEEDBACK: Readonly<Record<string, Feedback>> = {
  TAX_ID: { code: 'tax-id', field: 'taxId', message: "The tax id does not match the legal name on record. Enter the legal name and tax id exactly as the tax authority's letter shows them (in the US, the IRS CP575 or 147C letter), then resubmit." },
  STOCK_SYMBOL: { code: 'stock-symbol', field: 'stock', message: "The stock exchange and ticker could not be matched to this business. Check them as the exchange lists the company, or register it as a private company if it is not listed." },
  NONPROFIT: { code: 'nonprofit', field: 'entityType', message: "No tax-exempt (501(c)) status was found for this tax id. Register as a non-profit only with that status; otherwise choose the business's real legal form." },
  GOVERNMENT_ENTITY: { code: 'government-entity', field: 'entityType', message: 'The business could not be confirmed as a government body. Choose its real legal form, or appeal with proof that it is one.' },
  OTHERS: { code: 'other', field: null, message: 'The carriers could not verify the business from its details. Check that the legal name, address and website match public records, then resubmit, or appeal if they already do.' },
};
const ERROR_FEEDBACK: Readonly<Record<string, string>> = { '30795': 'TAX_ID', '30796': 'STOCK_SYMBOL', '30797': 'GOVERNMENT_ENTITY', '30798': 'NONPROFIT', '30799': 'OTHERS' };

export function feedbackOf(facts: BrandFacts): Feedback[] {
  const fromErrors = (facts.errors ?? []).flatMap((e) => {
    const code = e.errorCode === null ? undefined : ERROR_FEEDBACK[e.errorCode];
    return code === undefined ? [] : [code];
  });
  const codes = [...(facts.feedback ?? []), ...fromErrors];
  const out: Feedback[] = [];
  for (const code of codes) {
    const found = FEEDBACK[code.toUpperCase()] ?? FEEDBACK['OTHERS'];
    if (found !== undefined && !out.some((f) => f.code === found.code)) out.push(found);
  }
  return out;
}

export function reachedRegistry(f: BrandFacts): boolean {
  if (f.registryId !== undefined && f.registryId !== null) return true;
  return f.status === 'approved' || f.status === 'suspended';
}

function statusOf(d: BrandData, f: BrandFacts, confirms: 'code' | 'reply'): BrandStatus {
  const asBefore = (f.status === 'failed' && d.before === 'rejected') || (f.status === 'suspended' && d.before === 'suspended');
  if (d.status === 'deleting' && (f.status === 'approved' || f.status === 'pending' || f.status === 'in-review' || asBefore)) return 'deleting';
  const confirmed = f.identity === 'verified' || f.identity === 'vetted-verified' || f.confirmation === 'confirmed';
  switch (f.status) {
    case 'pending':
      return d.type === 'sole-proprietor' && d.status === 'awaiting-code' && !confirmed ? 'awaiting-code' : 'pending';
    case 'in-review':
      return 'in-review';
    case 'approved':
      return d.type === 'sole-proprietor' && confirms === 'reply' && !confirmed ? 'awaiting-code' : 'approved';
    case 'failed':
      return 'rejected';
    case 'suspended':
      return 'suspended';
    case 'deletion-pending':
      return 'deleting';
    case 'deleted':
      return 'deleted';
    case 'deletion-failed':
      return d.before ?? (d.status === 'deleting' ? 'approved' : d.status);
  }
}

function reasonOf(status: BrandStatus, f: BrandFacts, feedback: readonly Feedback[], given: string | null): string | null {
  if (status === 'suspended') return 'The carriers suspended this brand for a possible breach of their registration rules. Its texts stop; only the carrier’s support can lift it, so contact support.';
  if (status !== 'rejected') return null;
  const said = [...new Set([f.reason ?? '', ...(f.errors ?? []).map((e) => e.description)].map((s) => s.trim()).filter((s) => s !== ''))].join(' ');
  const plain =
    feedback.length > 0
      ? 'The carriers could not verify the business from the details it gave. Fix what they found, then resubmit.'
      : ((said === '' ? given : null) ?? 'The carriers did not register the brand. Check that its legal name, tax number, address and website match public records, then resubmit.');
  return withDetails(plain, said);
}

export function applyFacts(d: BrandData, f: BrandFacts, now: string, confirms: 'code' | 'reply', given: { reason: string | null; field: string | null } = { reason: null, field: null }): BrandData {
  const status = statusOf(d, f, confirms);
  const asWas = f.status === 'deletion-failed';
  const feedback = asWas || (f.feedback === undefined && f.errors === undefined) ? (d.feedback ?? []) : feedbackOf(f);
  const next: BrandData = { ...d, status };
  if (f.identity !== undefined) next.identity = f.identity;
  if (f.registryId !== undefined) next.registryId = f.registryId;
  if (f.russell3000 !== undefined && f.russell3000 !== null) next.russell3000 = f.russell3000;
  if (f.score !== undefined) {
    if (f.score !== (d.trustScore ?? null)) next.scoredAt = f.score === null ? null : now;
    next.trustScore = f.score;
  }
  next.feedback = feedback;
  const held = status === 'deleting' || asWas;
  next.rejectionReason = held ? d.rejectionReason : reasonOf(status, f, feedback, given.reason);
  next.rejectedField = held ? d.rejectedField : status === 'rejected' ? (given.field ?? feedback.find((x) => x.field !== null)?.field ?? null) : null;
  const vetting = f.vetting ?? (f.identity === 'vetted-verified' && d.vetting?.status === 'pending' ? 'vetted' : undefined);
  if (vetting !== undefined && vetting !== null && d.vetting && (vetting !== 'pending' || d.vetting.status === 'pending')) {
    next.vetting = { ...d.vetting, status: vetting };
    if (vetting === 'vetted' && d.type === 'low-volume') next.type = 'standard';
    if (vetting === 'vetted' && d.vetting.status === 'pending') next.scoredAt = now;
  }
  if (f.authentication !== undefined && f.authentication !== null) next.authentication = { email: d.contact.email, retries: 0, ...(d.authentication ?? {}), status: f.authentication };
  if (d.type === 'sole-proprietor' && status !== 'awaiting-code') next.code = null;
  if (d.type === 'sole-proprietor' && status === 'awaiting-code' && (d.code ?? null) === null) {
    const sent = f.at !== undefined && f.at !== null && Number.isFinite(Date.parse(f.at)) ? new Date(Date.parse(f.at)).toISOString() : now;
    next.code = { phone: d.contact.phone, sentAt: sent, expiresAt: new Date(Date.parse(sent) + CODE_HOURS * 3_600_000).toISOString(), resends: 0 };
  }
  if (d.appeal?.status === 'requested' && appealAnswered(d, f, feedback)) next.appeal = { ...d.appeal, status: 'accepted' };
  const deleting = d.status === 'deleting' || (d.request?.kind === 'delete' && d.request.status === 'with-support');
  if (!deleting || f.status === 'deletion-failed') next.before = null;
  return next;
}

const APPEALED_FLAG: Readonly<Record<string, string>> = { nonprofit: 'nonprofit', government: 'government-entity', 'stock-symbol': 'stock-symbol', 'tax-id': 'tax-id' };

function appealAnswered(d: BrandData, f: BrandFacts, feedback: readonly Feedback[]): boolean {
  const a = d.appeal;
  if (!a) return false;
  if (a.category === 'score') return f.score !== undefined && f.score !== null && f.score !== (d.trustScore ?? null);
  const verifiedNow = f.identity === 'verified' || f.identity === 'vetted-verified';
  if (d.identity === 'unverified') return verifiedNow;
  const flag = APPEALED_FLAG[a.category];
  const told = f.feedback !== undefined || f.errors !== undefined;
  return flag !== undefined && told && !feedback.some((x) => x.code === flag);
}

export function actionsOf(d: BrandData, confirms: 'code' | 'reply', now: number): z.output<typeof BrandAction>[] {
  const out: z.output<typeof BrandAction>[] = [];
  const gone = d.status === 'deleting' || d.status === 'deleted';
  if (gone) return out;
  if (d.status === 'rejected') out.push('resubmit');
  if (d.status === 'awaiting-code') {
    if (confirms === 'code') out.push('confirm-code');
    out.push('resend-code');
  }
  const withSupport = d.request?.status === 'with-support';
  if (d.type === 'low-volume' && d.status === 'approved' && d.vetting?.status !== 'pending' && !withSupport) out.push('upgrade');
  if (d.stock !== undefined && (d.authentication?.status === 'failed' || d.authentication?.status === 'expired')) out.push('retry-authentication');
  if (!appealWaiting(d) && !withSupport && appealable(d, now) !== null) out.push('appeal');
  if (!withSupport) out.push('delete');
  return out;
}

export const filedOf = (b: Obj<BrandData>): BrandData => (b.data.filedAt !== undefined || b.createdAt === '' ? b.data : { ...b.data, filedAt: b.createdAt });

export function identityAppealClosed(d: Pick<BrandData, 'filedAt'>, now: number): boolean {
  const filed = d.filedAt === undefined ? Number.NaN : Date.parse(d.filedAt);
  return Number.isFinite(filed) && now - filed > IDENTITY_APPEAL_DAYS * 86_400_000;
}

type AppealCategory = z.output<typeof BrandAppealCategory>;

export function appealable(d: BrandData, now: number): { kind: 'identity' | 'score'; revet: boolean; categories: AppealCategory[] } | null {
  const decided = d.status === 'rejected' || d.status === 'approved';
  const late = identityAppealClosed(d, now);
  if (d.identity === 'unverified' && decided) return late ? null : { kind: 'identity', revet: false, categories: ['tax-id', 'stock-symbol', 'nonprofit', 'government', 'other'] };
  const FLAGGED: Readonly<Record<string, AppealCategory>> = { nonprofit: 'nonprofit', 'government-entity': 'government', 'stock-symbol': 'stock-symbol', 'tax-id': 'tax-id' };
  const flagged = late ? [] : (d.feedback ?? []).flatMap((f): AppealCategory[] => {
    const category = FLAGGED[f.code];
    return category === undefined ? [] : [category];
  });
  const scored = d.type === 'standard' && d.status === 'approved' && d.trustScore !== undefined && d.trustScore !== null;
  if (decided && (flagged.length > 0 || scored)) {
    const at = d.scoredAt === undefined || d.scoredAt === null ? null : Date.parse(d.scoredAt);
    return { kind: scored && flagged.length === 0 ? 'score' : 'identity', revet: scored && at !== null && now - at > SCORE_APPEAL_DAYS * 86_400_000, categories: [...flagged, ...(scored ? (['score'] as const) : [])] };
  }
  return null;
}

export function brandOut(b: Obj<BrandData>, confirms: 'code' | 'reply', now: number): z.output<typeof Brand> {
  const d = filedOf(b);
  return {
    id: b.id,
    sendingBusinessId: d.sendingBusinessId,
    type: d.type,
    legalName: d.legalName,
    taxId: d.taxId,
    address: d.address,
    website: d.website,
    contact: d.contact,
    entityType: (d.entityType ?? null) as z.output<typeof Brand>['entityType'],
    industry: (d.industry ?? null) as z.output<typeof Brand>['industry'],
    stock: d.stock ?? null,
    status: d.status,
    rejectionReason: d.rejectionReason,
    rejectedField: d.rejectedField,
    carrierGroup: d.carrierGroup,
    carrierGroupChangeable: false as const,
    fee: money(d.feeMicros),
    identity: d.identity ?? null,
    trustScore: d.trustScore ?? null,
    carrierId: d.registryId ?? null,
    feedback: d.feedback ?? [],
    limits: limitsOf(d.type, d.trustScore ?? null, d.russell3000 === true),
    vetting: d.vetting ?? null,
    authentication: d.authentication ?? null,
    code: d.code ?? null,
    appeal: d.appeal === undefined || d.appeal === null ? null : { status: d.appeal.status, category: d.appeal.category, filedAt: d.appeal.filedAt, explanation: d.appeal.explanation, newVetting: d.appeal.revet === true },
    request: d.request ?? null,
    actions: actionsOf(d, confirms, now),
    appealCategories: appealable(d, now)?.categories ?? [],
    scoreAppealRevets: appealable(d, now)?.revet === true,
  };
}
