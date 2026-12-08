// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

type Dims = Readonly<Record<string, string | number | boolean | null>>;

interface Fact {
  id: string;
  at: string;
  value?: number;
  currency?: string | null;
  contactId?: string | null;
  dims?: Dims;
  deleted?: boolean;
}

interface Projection {
  event: string;
  fact: string;
  project(data: Readonly<Record<string, unknown>>): Fact | null;
}

type Measure = { count: true } | { sum: string } | { distinct: string };

interface MetricDefinition {
  key: string;
  name: string;
  module: string;
  unit: 'count' | 'money' | 'seconds' | 'ratio';
  exact: boolean;
  riseIsGood: boolean;
  breakdowns: readonly string[];
  filters: readonly string[];
  dateBy: readonly string[];
  source: { type: 'facts'; fact: string; measure: Measure; where?: Readonly<Record<string, string | boolean>> };
  projections?: readonly Projection[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function whose(d: Readonly<Record<string, unknown>>): { contactId: string | null; dims: { affiliateId: string | null; programId: string | null } } | null {
  const affiliateId = str(d['affiliateId']);
  if (affiliateId === null) return null;
  return { contactId: str(d['affiliateContactId']), dims: { affiliateId, programId: str(d['programId']) } };
}

const CLICK: Projection = {
  event: 'affiliates.link.clicked',
  fact: 'affiliate-click',
  project(d) {
    const id = str(d['clickId']);
    const at = str(d['at']);
    const who = whose(d);
    if (!id || !at || !who) return null;
    return { id, at, contactId: who.contactId, dims: { ...who.dims, via: str(d['via']) }, deleted: d['counts'] !== true };
  },
};

const REFERRAL: Projection = {
  event: 'affiliates.referral.recorded',
  fact: 'affiliate-referral',
  project(d) {
    const customer = str(d['contactId']);
    const at = str(d['at']);
    const who = whose(d);
    if (!customer || !at || !who) return null;
    return { id: `${who.dims.affiliateId}:${customer}`, at, contactId: who.contactId, dims: who.dims };
  },
};

const REVENUE: Projection = {
  event: 'affiliates.commission.saved',
  fact: 'affiliate-revenue',
  project(d) {
    const id = str(d['commissionId']);
    const at = str(d['earnedAt']);
    const who = whose(d);
    if (!id || !at || !who || d['level'] !== 1 || d['saleKind'] === 'sign-up') return null;
    return { id, at, value: num(d['saleMicros']) ?? 0, currency: str(d['currency']), contactId: who.contactId, dims: { ...who.dims, kind: 'sale' } };
  },
};

const REVENUE_BACK: Projection = {
  event: 'affiliates.commission.reversed',
  fact: 'affiliate-revenue',
  project(d) {
    const id = str(d['commissionId']);
    const at = str(d['at']);
    const who = whose(d);
    if (!id || !at || !who || d['level'] !== 1) return null;
    return { id: `${id}:back:${at}`, at, value: num(d['saleMicros']) ?? 0, currency: str(d['currency']), contactId: who.contactId, dims: { ...who.dims, kind: 'refund' } };
  },
};

const COMMISSION: Projection = {
  event: 'affiliates.commission.saved',
  fact: 'affiliate-commission',
  project(d) {
    const id = str(d['commissionId']);
    const at = str(d['earnedAt']);
    const who = whose(d);
    if (!id || !at || !who) return null;
    return { id, at, value: num(d['commissionMicros']) ?? 0, currency: str(d['currency']), contactId: who.contactId, dims: { ...who.dims, level: num(d['level']), kind: 'earned' } };
  },
};

const COMMISSION_BACK: Projection = {
  event: 'affiliates.commission.reversed',
  fact: 'affiliate-commission',
  project(d) {
    const id = str(d['commissionId']);
    const at = str(d['at']);
    const who = whose(d);
    if (!id || !at || !who) return null;
    return { id: `${id}:back:${at}`, at, value: num(d['commissionMicros']) ?? 0, currency: str(d['currency']), contactId: who.contactId, dims: { ...who.dims, level: num(d['level']), kind: 'taken-back' } };
  },
};

const PAID: Projection = {
  event: 'affiliates.payout.paid',
  fact: 'affiliate-payout',
  project(d) {
    const id = str(d['payoutId']);
    const at = str(d['paidAt']);
    const who = whose(d);
    if (!id || !at || !who) return null;
    return { id, at, value: num(d['amountMicros']) ?? 0, currency: str(d['currency']), contactId: who.contactId, dims: who.dims };
  },
};

const FIELDS = ['programId', 'affiliateId'];

const metric = (key: string, name: string, unit: MetricDefinition['unit'], source: MetricDefinition['source'], projections?: readonly Projection[]): MetricDefinition => ({
  key,
  name,
  module: 'marketing',
  unit,
  exact: true,
  riseIsGood: true,
  breakdowns: FIELDS,
  filters: FIELDS,
  dateBy: ['happenedAt'],
  source,
  ...(projections === undefined ? {} : { projections }),
});

export const AFFILIATE_METRICS: readonly MetricDefinition[] = [
  metric('affiliates.clicks', 'Affiliate link clicks', 'count', { type: 'facts', fact: 'affiliate-click', measure: { count: true } }, [CLICK]),
  metric('affiliates.new-contacts', 'Contacts referred by affiliates', 'count', { type: 'facts', fact: 'affiliate-referral', measure: { count: true } }, [REFERRAL]),
  metric('affiliates.sales', 'Affiliate sales', 'count', { type: 'facts', fact: 'affiliate-revenue', measure: { count: true }, where: { kind: 'sale' } }, [REVENUE, REVENUE_BACK]),
  metric('affiliates.revenue', 'Affiliate revenue', 'money', { type: 'facts', fact: 'affiliate-revenue', measure: { sum: 'value' } }),
  metric('affiliates.commissions-owed', 'Affiliate commissions earned', 'money', { type: 'facts', fact: 'affiliate-commission', measure: { sum: 'value' } }, [COMMISSION, COMMISSION_BACK]),
  metric('affiliates.commissions-paid', 'Affiliate commissions paid', 'money', { type: 'facts', fact: 'affiliate-payout', measure: { sum: 'value' } }, [PAID]),
];
