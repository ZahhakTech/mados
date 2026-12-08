// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { UNPRICED, walletRefused } from '@mados/shared';
import type { AnyTool, Reservations, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { type UsageFollower, createUsageFollower, ensureWallet, shownPrices } from '../follower.ts';
import { type ProviderBilling, createPlatformJobs } from '../platform-jobs.ts';
import { TOKEN_ITEMS, type PriceLine } from '../prices.ts';
import type { SupplierPricing, SupplierRates } from '../supplier.ts';
import { rateTools } from './rates.ts';
import type { RefusalReason, WalletConfig } from '../types.ts';
import { Wallet, defaultConfig } from '../wallet.ts';
import { balanceTools } from './balance.ts';
import { type BillingCardRef, type ClientCards, DEFAULT_LIMITS, type Deps, type PlatformEvents, type PlatformPayments, type WalletLimits, serviceFor } from './common.ts';
import { autoRecharger } from './auto-recharge.ts';
import { owedEntries } from './entries.ts';
import { pendingMoney } from './pending.ts';
import { type ProviderEvent, eventTools, handleProviderEvent } from './events.ts';
import { type SettingUndoTarget, capPassed, settingUndoTargets, settingsTools } from './settings.ts';
import { rebillingTools, rebillingUndoTarget, REBILLING_KIND } from './rebilling.ts';
import { topUpTools } from './topups.ts';
import { reversalApplier, usageTools } from './usage.ts';

export interface WalletToolsOptions {
  pools: { app?: Pool; migrator: Pool };
  db?: unknown;
  now?: () => number;
  platformPayments: PlatformPayments;
  clientCards?: ClientCards;
  platformEvents?: PlatformEvents;
  limits?: Partial<WalletLimits>;
  priceBook?: { version: number; validFrom: Date; items: Record<string, PriceLine> };
  usagePollMs?: number;
  onError?: (error: unknown) => void;
  providerBilling?: ProviderBilling;
  supplier?: { rates: () => readonly SupplierRates[]; pricing: SupplierPricing };
  runtime?: () => Pick<Runtime, 'logStanding'>;
  boughtFromUs?: (provider: string) => boolean;
  exchange?: WalletConfig['exchange'];
  margins?: WalletConfig['margins'];
}

export interface WalletRoutes {
  route(service: string, to: string, from: string | null): string | null;
  imports(prefix: string): boolean;
  imported(scope: string): boolean;
  legApart(item: string, at: string): boolean;
}

export interface WalletToolsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, SettingUndoTarget>>;
  handleProviderEvent(event: ProviderEvent): Promise<boolean>;
  usage: UsageFollower;
  reservations: Reservations & Required<Pick<Reservations, 'guidePrice' | 'guideFor'>>;
  routes: WalletRoutes;
  ready: Promise<void>;
  settle(): Promise<void>;
  sweep(): Promise<void>;
  close(): Promise<void>;
}

const INBOUND_ITEMS: ReadonlySet<string> = new Set(['voice.in', 'voice.tollfree.in']);

const AUTO_SWEEP_MS = 60_000;

const HOLDS_AGAIN = 8;

export function createWalletTools(options: WalletToolsOptions): WalletToolsModule {
  const deps: Deps = {
    migrator: options.pools.migrator,
    now: options.now ?? Date.now,
    platformPayments: options.platformPayments,
    clientCards: options.clientCards ?? null,
    platformEvents: options.platformEvents ?? null,
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    boughtFromUs: options.boughtFromUs ?? (() => true),
    ...(options.exchange === undefined ? {} : { exchange: options.exchange }),
    ...(options.margins === undefined ? {} : { margins: options.margins }),
  };
  const tools = [...balanceTools(deps), ...topUpTools(deps), ...usageTools(deps), ...settingsTools(deps), ...eventTools(deps), ...rebillingTools(deps), ...rateTools(deps)];
  const book = options.priceBook;
  const initialWallet = serviceFor(deps);
  let guidePrices = initialWallet.prices;
  const ready = book ? initialWallet.publishPrices(book.version, book.validFrom, book.items) : initialWallet.reloadPrices();
  const recharge = autoRecharger(deps, (error) => options.onError?.(error));
  const pending = pendingMoney(deps, (error) => options.onError?.(error));
  const runtime = options.runtime;
  const composedRuntime = (): Pick<Runtime, 'logStanding'> | null => {
    if (runtime === undefined) return null;
    try {
      return runtime();
    } catch {
      return null;
    }
  };
  const entries = owedEntries(deps, composedRuntime, (error) => options.onError?.(error));
  const reversals = reversalApplier(deps, (error) => options.onError?.(error));
  const jobs = createPlatformJobs({ migrator: deps.migrator, service: () => serviceFor(deps), now: deps.now, billing: options.providerBilling ?? null, supplier: options.supplier ?? null });
  let lastSweep = Number.NEGATIVE_INFINITY;
  const usage = createUsageFollower({
    migrator: deps.migrator,
    service: async () => {
      await ready;
      return serviceFor(deps);
    },
    ...(options.usagePollMs === undefined ? {} : { pollMs: options.usagePollMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    afterPass: async (accountIds, prices) => {
      guidePrices = prices;
      const step = async (work: () => Promise<unknown>): Promise<void> => {
        try {
          await work();
        } catch (error) {
          options.onError?.(error);
        }
      };
      await step(() => recharge.check(accountIds));
      await step(() => reversals.apply());
      await step(() => jobs.run());
      if (performance.now() - lastSweep < AUTO_SWEEP_MS) return;
      lastSweep = performance.now();
      await step(() => recharge.sweep());
      await step(() => pending.sweep());
      await step(() => entries.sweep());
    },
  });
  const holder = (tenant: { accountId: string }, subAccountId: string | null): string => subAccountId ?? tenant.accountId;
  const inbound = (item: string): boolean => /^voice\.in(\.|$)/.test(item) || INBOUND_ITEMS.has(item);
  const routes: WalletRoutes = {
    route: (service, to, from) => guidePrices.routeItem(service, to, from, new Date(deps.now())),
    imports: (prefix) => guidePrices.importsAny(prefix, new Date(deps.now())),
    imported: (scope) => guidePrices.importedScope(scope, new Date(deps.now())),
    legApart: (item, at) => guidePrices.legApart(item, new Date(at)),
  };
  const reservations: WalletToolsModule['reservations'] = {
    guidePrice(item, units) {
      return Number(guidePrices.ours(item, BigInt(units), guidePrices.versionAt(new Date(deps.now())), null));
    },
    async guideFor(accountId) {
      const margins = deps.margins === undefined ? null : await deps.margins(accountId, deps.migrator);
      const prices = guidePrices;
      const caps = defaultConfig(deps.now).ai;
      return (item, units) => {
        const at = new Date(deps.now());
        return Number(prices.estimate({ accountId, item, units: BigInt(units), version: prices.versionAt(at), at, rebill: null, margins }, caps).slice);
      };
    },
    async reserve({ tenant, subAccountId: named, key, item, units, holdDays }) {
      const w = serviceFor(deps);
      const subAccountId = holder(tenant, named);
      await ensureWallet(w, tenant.accountId, subAccountId);
      await w.reloadPrices();
      try {
        const version = w.prices.versionAt(new Date(deps.now()));
        for (const priced of TOKEN_ITEMS[item] ?? [item]) w.prices.ours(priced, 1n, version, null);
      } catch {
        return { status: 'refused' as const, reason: UNPRICED, message: walletRefused(UNPRICED, null) };
      }
      const refused = (reason: RefusalReason) => ({ status: 'refused' as const, reason, message: Wallet.refusalMessage(reason) });
      if (!w.holdable(item)) return refused('unpriced');
      const capped = named !== null && !inbound(item);
      const over = capped ? await capPassed(deps, tenant.accountId, subAccountId, await w.estimate(subAccountId, item, BigInt(units))) : null;
      if (over !== null) return refused(over);
      const hold = (opId: string) => w.reserve({ subAccountId, accountId: tenant.accountId, opId, item, units: BigInt(units), ...(inbound(item) ? { useFloor: true } : {}), ...(holdDays === undefined ? {} : { holdDays }) });
      let opId = key;
      let r = await hold(opId);
      for (let again = 1; r.status === 'replay' && (await w.reservationOpen(subAccountId, r.reservationId))?.open !== true; again++) {
        if (again > HOLDS_AGAIN) throw new Error(`the Wallet found ${again} closed holds under ${key}`);
        opId = `${key}:after:${r.reservationId}`;
        r = await hold(opId);
      }
      if (r.status === 'refused') return refused(r.reason);
      const passed = capped ? await capPassed(deps, tenant.accountId, subAccountId) : null;
      if (passed !== null) {
        await reservations.release({ tenant, subAccountId, key: opId, id: r.reservationId, item });
        return refused(passed);
      }
      return { status: 'reserved', id: r.reservationId };
    },
    shown: ({ tenant, subAccountId, asks }) => shownPrices(serviceFor(deps), tenant.accountId, subAccountId, asks),
    async isOpen({ tenant, subAccountId, id }) {
      return (await serviceFor(deps).reservationOpen(holder(tenant, subAccountId), id))?.open === true;
    },
    async held({ tenant, subAccountId, id }) {
      const held = await serviceFor(deps).reservationOpen(holder(tenant, subAccountId), id);
      return held?.open === true ? { item: held.item, units: held.units } : null;
    },
    async estimate({ tenant, subAccountId: named, item, units }) {
      const w = serviceFor(deps);
      const subAccountId = holder(tenant, named);
      await ensureWallet(w, tenant.accountId, subAccountId);
      await w.reloadPrices();
      if (!w.holdable(item)) return null;
      return { amountMicros: Number(await w.estimate(subAccountId, item, BigInt(units))), currency: 'USD' };
    },
    async cost({ tenant, subAccountId: named, item, quantity, quantityOut }) {
      const w = serviceFor(deps);
      const subAccountId = holder(tenant, named);
      await ensureWallet(w, tenant.accountId, subAccountId);
      await w.reloadPrices();
      const { ours } = await w.usageCost(subAccountId, item, BigInt(quantity), BigInt(quantityOut));
      return { amountMicros: Number(ours), currency: 'USD' };
    },
    async release({ tenant, subAccountId: named, key, id, item }) {
      const w = serviceFor(deps);
      const subAccountId = holder(tenant, named);
      await w.reloadPrices();
      const at = w.cfg.clock();
      await w.settle({ subAccountId, opId: `${key}:released`, reservationId: id, provider: w.prices.provider(TOKEN_ITEMS[item]?.[0] ?? item, w.prices.versionAt(at)), providerRef: null, direction: 'outbound', item, quantity: 0n, happenedAt: at });
    },
    async attempted({ tenant, subAccountId, key, id }) {
      const w = serviceFor(deps);
      const sub = holder(tenant, subAccountId);
      if (await w.markAttempted(sub, key)) return;
      const held = await w.reservationOpen(sub, id);
      if (held !== null && held.opId !== key) await w.markAttempted(sub, held.opId);
    },
    routes,
  };
  return {
    tools,
    reservations,
    routes,
    undoTargets: { ...settingUndoTargets, [REBILLING_KIND]: rebillingUndoTarget(deps) },
    handleProviderEvent: (event) => handleProviderEvent(deps, event),
    usage,
    ready,
    settle: async () => {
      await usage.runOnce();
    },
    sweep: async () => {
      await reversals.apply();
      await recharge.sweep();
      await pending.sweep();
      await entries.sweep();
      await jobs.run();
    },
    close: async () => {
      await usage.stop();
      await ready.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}

export type { BillingCardRef, ClientCards, PlatformEvents, PlatformPayments, ProviderEvent, SettingUndoTarget, WalletLimits };

export interface UsagePricing {
  cost(r: { accountId: string; subAccountId: string | null; item: string; quantity: number; quantityOut?: number }): Promise<{
    ours: { amountMicros: number; currency: string };
    theirs: { amountMicros: number; currency: string } | null;
  }>;
  rebilled(accountId: string, asks: readonly { item: string; markupBps: number; currency: string }[]): Promise<(number | null)[]>;
  ours(accountId: string, asks: readonly { item: string; units: number }[]): Promise<(number | null)[]>;
  client(accountId: string, subAccountId: string, asks: readonly { item: string; units: number; unitsOut?: number }[]): Promise<({ amountMicros: number; currency: string } | null)[] | null>;
}

export function createWalletPricing(options: { migrator: Pool; now?: () => number; boughtFromUs?: (provider: string) => boolean; exchange?: WalletConfig['exchange']; margins?: WalletConfig['margins'] }): UsagePricing {
  const now = options.now ?? Date.now;
  const wallet = () =>
    new Wallet(options.migrator, {
      ...defaultConfig(now),
      ...(options.boughtFromUs === undefined ? {} : { boughtFromUs: options.boughtFromUs }),
      ...(options.exchange === undefined ? {} : { exchange: options.exchange }),
      ...(options.margins === undefined ? {} : { margins: options.margins }),
    });
  return {
    async rebilled(accountId, asks) {
      const w = wallet();
      await w.reloadPrices();
      return (await w.markupPrices(accountId, asks)).map((p) => (p === null ? null : Number(p)));
    },
    async ours(accountId, asks) {
      const w = wallet();
      await w.reloadPrices();
      return (await w.ourPrices(accountId, asks.map((a) => ({ item: a.item, units: BigInt(a.units) })))).map((p) => (p === null ? null : Number(p)));
    },
    client: (accountId, subAccountId, asks) => shownPrices(wallet(), accountId, subAccountId, asks),
    async cost({ accountId, subAccountId: named, item, quantity, quantityOut }) {
      const w = wallet();
      const subAccountId = named ?? accountId;
      await ensureWallet(w, accountId, subAccountId);
      await w.reloadPrices();
      const priced = await w.usageCost(subAccountId, item, BigInt(quantity), BigInt(quantityOut ?? 0));
      return {
        ours: { amountMicros: Number(priced.ours), currency: 'USD' },
        theirs: priced.theirs === null ? null : { amountMicros: Number(priced.theirs.amount), currency: priced.theirs.currency },
      };
    },
  };
}
