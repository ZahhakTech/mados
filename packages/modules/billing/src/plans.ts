// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import * as z from 'zod';

export interface PlanConfig {
  id: string;
  name: string;
  priceMicros: number;
  currency: string;
  includedSubAccounts: number | null;
  subAccountLimit: number | null;
  extraMinimumMicros: number | null;
  trialDays: number;
  code?: string | null | undefined;
  signupFor?: AccountKind | undefined;
  limits: PlanLimits;
  branding: Branding;
  rebilling: boolean;
  ownCarrier: boolean;
  founding: readonly FoundingCohort[];
  annualMonths: number | null;
  margins: { usage: number; ai: number } | null;
}

export type BillingInterval = 'month' | 'year';

export interface FoundingCohort {
  throughPlace: number;
  priceMicros: number;
}

export interface PlanLimits {
  contacts: number | null;
  activeWorkflows: number | null;
  sites: number | null;
  calendars: number | null;
}

export type Branding = 'none' | 'domains' | 'full';

export const PLAN_LIMITS = ['contacts', 'active-workflows', 'sites', 'calendars', 'brand-domains', 'branding', 'rebilling', 'own-carrier'] as const;
export type PlanLimit = (typeof PLAN_LIMITS)[number];

const NO_LIMITS: PlanLimits = { contacts: null, activeWorkflows: null, sites: null, calendars: null };

export type AccountKind = 'agency' | 'single-business';

const count = z.number().int().nonnegative();

const PlanEntry = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    name: z.string().trim().min(1).max(100),
    priceMicros: count,
    currency: z.string().regex(/^[A-Z]{3}$/),
    includedSubAccounts: count.nullable().optional(),
    subAccountLimit: z.number().int().positive().nullable().optional(),
    extraMinimumMicros: count.nullable().optional(),
    trialDays: count.max(365).optional(),
    code: z.string().trim().min(6).optional(),
    codeFrom: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
    signupFor: z.enum(['agency', 'single-business']).optional(),
    limits: z
      .object({ contacts: count.nullable().optional(), activeWorkflows: count.nullable().optional(), sites: count.nullable().optional(), calendars: count.nullable().optional() })
      .strict()
      .optional(),
    branding: z.enum(['none', 'domains', 'full']).optional(),
    rebilling: z.boolean().optional(),
    ownCarrier: z.boolean().optional(),
    founding: z.array(z.object({ throughPlace: z.number().int().positive(), priceMicros: count }).strict()).optional(),
    launchPriceMicros: count.optional(),
    margins: z.object({ usage: count.max(100_000), ai: count.max(100_000) }).strict().optional(),
  })
  .strict();

const PlanFile = z
  .object({
    about: z.string().optional(),
    annualMonths: z.number().int().min(1).max(12).optional(),
    launchAgencies: count.optional(),
    plans: z.array(PlanEntry).min(1),
  })
  .strict();

type Settings = Readonly<Record<string, string | undefined>>;

export function parsePlans(text: string, settings: Settings = {}): readonly PlanConfig[] {
  const parsed = PlanFile.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`billing: the Plans configuration is not valid: ${z.prettifyError(parsed.error)}`);
  const plans: PlanConfig[] = [];
  for (const entry of parsed.data.plans) {
    const code = entry.codeFrom === undefined ? entry.code : settings[entry.codeFrom]?.trim();
    if (entry.codeFrom !== undefined && (code === undefined || code === '')) continue;
    plans.push({
      id: entry.id,
      name: entry.name,
      priceMicros: entry.priceMicros,
      currency: entry.currency,
      includedSubAccounts: entry.includedSubAccounts ?? null,
      subAccountLimit: entry.subAccountLimit ?? null,
      extraMinimumMicros: entry.extraMinimumMicros ?? null,
      trialDays: entry.trialDays ?? 0,
      ...(code === undefined ? {} : { code }),
      ...(entry.signupFor === undefined ? {} : { signupFor: entry.signupFor }),
      limits: {
        contacts: entry.limits?.contacts ?? NO_LIMITS.contacts,
        activeWorkflows: entry.limits?.activeWorkflows ?? NO_LIMITS.activeWorkflows,
        sites: entry.limits?.sites ?? NO_LIMITS.sites,
        calendars: entry.limits?.calendars ?? NO_LIMITS.calendars,
      },
      branding: entry.branding ?? 'full',
      rebilling: entry.rebilling ?? true,
      ownCarrier: entry.ownCarrier ?? true,
      founding: entry.founding ?? (entry.launchPriceMicros !== undefined && (parsed.data.launchAgencies ?? 0) > 0 ? [{ throughPlace: parsed.data.launchAgencies ?? 0, priceMicros: entry.launchPriceMicros }] : []),
      annualMonths: entry.priceMicros > 0 && (entry.extraMinimumMicros ?? null) === null ? (parsed.data.annualMonths ?? null) : null,
      margins: entry.margins ?? null,
    });
  }
  checkPlans(plans);
  return plans;
}

export const SHIPPED_PLANS_FILE: URL = new URL('../plans.json', import.meta.url);

export const DEFAULT_PLANS: readonly PlanConfig[] = parsePlans(readFileSync(SHIPPED_PLANS_FILE, 'utf8'));

export function plansFromSettings(settings: Settings): readonly PlanConfig[] {
  const own = settings['MADOS_BILLING_PLANS']?.trim() ?? '';
  const plans = parsePlans(own === '' ? readFileSync(SHIPPED_PLANS_FILE, 'utf8') : own, settings);
  return own === '' && settings['MADOS_ENVIRONMENT'] === 'selfhost' ? plans.map((p) => ({ ...p, ownCarrier: true })) : plans;
}

export function defaultPlan(plans: readonly PlanConfig[]): PlanConfig | undefined {
  return [...plans].filter(offered).sort((a, b) => a.priceMicros - b.priceMicros)[0];
}

export function planForKind(plans: readonly PlanConfig[], kind: AccountKind): PlanConfig | undefined {
  return plans.find((plan) => offered(plan) && plan.signupFor === kind) ?? defaultPlan(plans);
}

export const offered = (plan: PlanConfig): boolean => plan.code === undefined || plan.code === null;

export function checkPlans(plans: readonly PlanConfig[]): void {
  if (plans.length === 0) throw new Error('billing: no Plans are configured');
  const ids = new Set<string>();
  for (const plan of plans) {
    if (ids.has(plan.id)) throw new Error(`billing: two Plans are configured with the id "${plan.id}"`);
    ids.add(plan.id);
    for (const amount of [plan.priceMicros, plan.extraMinimumMicros ?? 0, ...plan.founding.map((c) => c.priceMicros)]) {
      if (!Number.isSafeInteger(amount) || amount < 0 || amount % 10_000 !== 0) throw new Error(`billing: Plan "${plan.id}" has an amount that is not whole cents`);
    }
    plan.founding.forEach((cohort, i) => {
      const before = plan.founding[i - 1];
      if (before !== undefined && cohort.throughPlace <= before.throughPlace) throw new Error(`billing: Plan "${plan.id}" has founding cohorts out of order: each ends at a later place than the one before`);
      if (before !== undefined && cohort.priceMicros < before.priceMicros) throw new Error(`billing: Plan "${plan.id}" has a founding cohort cheaper than the one before it`);
      if (cohort.priceMicros >= plan.priceMicros) throw new Error(`billing: Plan "${plan.id}" has a founding price that is not below its price`);
    });
    if (plan.subAccountLimit !== null && plan.subAccountLimit < 1) throw new Error(`billing: Plan "${plan.id}" has a Sub-account limit below 1`);
    if (plan.code !== undefined && plan.code !== null && plan.code.trim().length < 6) throw new Error(`billing: Plan "${plan.id}" has a code shorter than 6 characters`);
  }
}

export const isFree = (plan: PlanConfig): boolean => plan.priceMicros === 0 && plan.extraMinimumMicros === null;

export const intervalMonths = (interval: BillingInterval): number => (interval === 'year' ? 12 : 1);

export const periodPrice = (plan: PlanConfig, monthly: number, interval: BillingInterval): number => (interval === 'year' ? monthly * (plan.annualMonths ?? 12) : monthly);

export const foundingPlaces = (plan: PlanConfig): number => plan.founding.at(-1)?.throughPlace ?? 0;

export function foundingPriceAt(plan: PlanConfig, place: number): number | null {
  return plan.founding.find((c) => c.throughPlace >= place)?.priceMicros ?? null;
}

export const priceFor = (plan: PlanConfig, foundingPriceMicros: number | null): number => (foundingPriceMicros === null ? plan.priceMicros : Math.min(foundingPriceMicros, plan.priceMicros));

export function limitOf(plan: PlanConfig, limit: PlanLimit): number | null {
  switch (limit) {
    case 'contacts':
      return plan.limits.contacts;
    case 'active-workflows':
      return plan.limits.activeWorkflows;
    case 'sites':
      return plan.limits.sites;
    case 'calendars':
      return plan.limits.calendars;
    case 'brand-domains':
      return plan.branding === 'none' ? 0 : null;
    case 'branding':
      return plan.branding === 'full' ? null : 0;
    case 'rebilling':
      return plan.rebilling ? null : 0;
    case 'own-carrier':
      return plan.ownCarrier ? null : 0;
  }
}

export function planAbove(plans: readonly PlanConfig[], limit: PlanLimit, count: number): PlanConfig | undefined {
  const above = (p: PlanConfig) => {
    const n = limitOf(p, limit);
    return n === null || n > count;
  };
  return [...plans].filter((p) => offered(p) && above(p)).sort((a, b) => a.priceMicros - b.priceMicros)[0];
}

export function planAllowing(plans: readonly PlanConfig[], count: number): PlanConfig | undefined {
  return [...plans].filter((p) => offered(p) && (p.subAccountLimit === null || p.subAccountLimit >= count)).sort((a, b) => a.priceMicros - b.priceMicros)[0];
}
