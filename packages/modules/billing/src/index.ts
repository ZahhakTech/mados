// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { PaymentProvider } from '@mados/payment-providers';
import { callReachOf, registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import { productName } from '@mados/shared';
import type { AnyTool, ToolContext } from '@mados/tools';
import type { Pool } from 'pg';
import { track } from './activity.ts';
import { DETAILS_KIND, INVOICE_KIND, SUBSCRIPTION_KIND, flushMail, invoiceSeen, type Deps, type Mailer } from './core.ts';
import type { InvoiceOut } from './shapes.ts';
import { runDue } from './job.ts';
import { DEFAULT_PLANS, checkPlans, type PlanConfig } from './plans.ts';
import { billingTools, billingUndoTargets } from './tools.ts';

export interface BillingOptions {
  pools: { migrator: Pool };
  provider: PaymentProvider;
  plans?: readonly PlanConfig[];
  off?: boolean;
  now?: () => number;
  sendEmail: Mailer['send'];
  from?: string;
  pollMs?: number;
  onError?: (source: string, error: unknown) => void;
}

export interface BillingModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  settle(): Promise<void>;
  run(movedMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function invoiceLoggedAs(context: ToolContext, snapshot: unknown): Promise<unknown> {
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray((snapshot as { lines?: unknown }).lines)) return snapshot;
  return invoiceSeen(snapshot as InvoiceOut, await callReachOf(context));
}

export function createBilling(options: BillingOptions): BillingModule {
  registerKindHooks(SUBSCRIPTION_KIND, { readBy: 'billing.get' });
  registerKindHooks(DETAILS_KIND, { readBy: 'billing.get' });
  registerKindHooks(INVOICE_KIND, { readBy: 'billing.invoices.get', accountLoggedAs: invoiceLoggedAs });
  const plans = options.off ? null : (options.plans ?? DEFAULT_PLANS);
  if (plans) checkPlans(plans);
  const now = options.now ?? Date.now;
  const deps: Deps = {
    plans,
    provider: options.provider,
    now,
    migrator: options.pools.migrator,
    mail: { from: options.from ?? `${productName()} Billing <billing@billing.invalid>`, send: options.sendEmail },
    onError: options.onError ?? (() => undefined),
    ready: plans ? mirrorPlans(options.pools.migrator, plans).then(() => setClock(options.pools.migrator, now)) : releaseFeatureLimits(options.pools.migrator, []),
  };
  deps.ready.catch((error: unknown) => deps.onError('billing.plans', error));
  const settle = async () => {
    if (plans === null) return;
    await track(deps.migrator, now());
    await flushMail(deps);
  };
  const run = async (movedMs = 0) => {
    if (plans === null) return;
    await setClock(deps.migrator, now);
    await track(deps.migrator, now() - movedMs);
    await runDue(deps, now());
    await flushMail(deps);
  };
  let timer: NodeJS.Timeout | null = null;
  if (options.pollMs !== undefined && plans !== null) {
    const tick = () => {
      run().catch((error: unknown) => deps.onError('billing.job', error));
    };
    timer = setInterval(tick, options.pollMs);
    timer.unref();
  }
  return {
    tools: billingTools(deps),
    undoTargets: billingUndoTargets(deps),
    settle,
    run,
    close() {
      if (timer) clearInterval(timer);
      return Promise.resolve();
    },
  };
}

async function mirrorPlans(migrator: Pool, plans: readonly PlanConfig[]): Promise<void> {
  for (const p of plans) {
    const code = p.code ? createHash('sha256').update(p.code, 'utf8').digest('hex') : null;
    await migrator.query(
      `INSERT INTO billing.plans (id, name, price_micros, currency, included_sub_accounts, trial_days, sub_account_limit, code_sha256, launch_price_micros, extra_minimum_micros, branding, rebilling, founding, annual_months)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, $10, $11, $12::jsonb, $13)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, price_micros = excluded.price_micros, currency = excluded.currency,
         included_sub_accounts = excluded.included_sub_accounts, trial_days = excluded.trial_days, sub_account_limit = excluded.sub_account_limit, code_sha256 = excluded.code_sha256,
         launch_price_micros = excluded.launch_price_micros, extra_minimum_micros = excluded.extra_minimum_micros, branding = excluded.branding, rebilling = excluded.rebilling,
         founding = excluded.founding, annual_months = excluded.annual_months`,
      [p.id, p.name, p.priceMicros, p.currency, p.includedSubAccounts, p.trialDays, p.subAccountLimit, code, p.extraMinimumMicros, p.branding, p.rebilling, JSON.stringify(p.founding), p.annualMonths],
    );
    if (p.founding.length > 0) await migrator.query('INSERT INTO billing.founding_offers (plan_id) VALUES ($1) ON CONFLICT (plan_id) DO NOTHING', [p.id]);
  }
  await releaseFeatureLimits(migrator, plans.map((p) => p.id));
}

async function releaseFeatureLimits(migrator: Pool, configured: string[]): Promise<void> {
  await migrator.query("UPDATE billing.plans SET branding = 'full', rebilling = true WHERE NOT (id = ANY ($1::text[])) AND (branding <> 'full' OR NOT rebilling)", [configured]);
}

async function setClock(migrator: Pool, now: () => number): Promise<void> {
  await migrator.query(
    `INSERT INTO billing.clock (id, offset_ms) VALUES (1, round($1::double precision - extract(epoch FROM clock_timestamp()) * 1000)::bigint)
     ON CONFLICT (id) DO UPDATE SET offset_ms = excluded.offset_ms`,
    [now()],
  );
}

export { DEFAULT_PLANS, SHIPPED_PLANS_FILE, defaultPlan, isFree, offered, parsePlans, planForKind, plansFromSettings, type PlanConfig, type PlanLimits } from './plans.ts';
export { NO_CARD, cardOnFile, type CardOnFile } from './card.ts';
export { planMargins, type PlanMargins } from './margins.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
