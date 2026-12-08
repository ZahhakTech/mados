// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, PRINCIPALS, dbOf, derivedId, invalid, json, kept, notFound, one, rows, type RecordUndoTarget } from '@mados/record-core';
import { CostKnown, notByAPerson, sameValue, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { BoundedInstant, monthsAfter } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Id, Interval, Money, accountTool, type Money as MoneyOut } from '../shapes.ts';
import { PAYMENT_ACCOUNTS, loadClient, requireBrand, requireSellingCurrency } from '../store.ts';
import { SUBSCRIPTION_CHANGE, SUBSCRIPTION_END, SUBSCRIPTION_PAGE, SUBSCRIPTION_RESUME, changeAtProvider, endAtProvider, providerPageOn, resumeAtProvider, type ProviderRefs, pageOrRefuse } from '../subscription-pages.ts';

export const RESALE_PRICE_KIND = 'resale-price';
export const RESALE_KIND = 'resale-subscription';
export const SUBSCRIPTION_CHANGED = 'reselling.subscription.changed';
export const END_TOOL = 'reselling.subscriptions.end';
const END_DUE = 'reselling.subscription-end-due';
const endKey = (id: string): string => `reselling.subscription-end:${id}`;
const CANCEL = 'reselling.cancel';
export const appProductKey = (developerAppId: string): string => `app:${developerAppId}`;
const APP_PRODUCT = 'app:';
const MONTH_MS = 30 * 86_400_000;

export const PRODUCTS: readonly { key: string; title: string; ourPrice: MoneyOut }[] = [
  { key: 'branded-app', title: 'Branded mobile app', ourPrice: { amountMicros: 49_000_000, currency: 'USD' } },
  { key: 'reputation-ai', title: 'AI review replies', ourPrice: { amountMicros: 29_000_000, currency: 'USD' } },
  { key: 'workflow-ai', title: 'AI workflow steps', ourPrice: { amountMicros: 19_000_000, currency: 'USD' } },
];

interface PriceState {
  productKey: string;
  brandId: string;
  price: MoneyOut;
  interval: 'month' | 'year';
  title?: string;
}

async function writePrice(db: ClientBase, id: string, s: PriceState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO resale_prices (account_id, id, product_key, brand_id, price, interval, title) VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6)
     ON CONFLICT (account_id, id) DO UPDATE SET price = EXCLUDED.price, interval = EXCLUDED.interval, title = coalesce(EXCLUDED.title, resale_prices.title), deleted_at = NULL, version = resale_prices.version + 1
     RETURNING version::text AS version`,
    [id, s.productKey, s.brandId, JSON.stringify(s.price), s.interval, s.title ?? null],
  );
  return Number(row?.version ?? 1);
}

async function moveToNextPrice(db: ClientBase, productKey: string, brandId: string, price: MoneyOut): Promise<Moved[]> {
  return rows<Moved>(
    db,
    `UPDATE resale_subscriptions r SET next_price = CASE WHEN r.price = $3::jsonb THEN NULL ELSE $3::jsonb END, version = r.version + 1
      FROM sub_accounts s WHERE s.id = r.sub_account_id AND s.account_id = r.account_id AND s.brand_id = $2
        AND r.account_id = tenancy.account_id() AND r.product_key = $1 AND r.status IN ('active', 'past-due')
      RETURNING r.id, r.sub_account_id, r.checkout_id, r.payment_account_id, r.provider_subscription_id`,
    [productKey, brandId, JSON.stringify(price)],
  );
}

interface Moved {
  id: string;
  sub_account_id: string;
  checkout_id: string | null;
  payment_account_id: string | null;
  provider_subscription_id: string | null;
}

const resaleReferences = (s: { id: string; checkout_id: string | null; provider_subscription_id: string | null }): ProviderRefs => ({
  references: [{ kind: 'subscription', id: s.id }, ...(s.checkout_id === null ? [] : [{ kind: 'checkout' as const, id: s.checkout_id }])],
  providerSubscriptionId: s.provider_subscription_id,
});

async function nextPriceAtProvider(context: ToolContext, brandId: string, moved: Moved[], terms: { name: string; price: MoneyOut; interval: 'month' | 'year' }): Promise<void> {
  if (moved.length === 0) return;
  let brandAccount: string | null | undefined;
  for (const s of moved) {
    if (s.payment_account_id === null && brandAccount === undefined) brandAccount = await brandPaymentAccount(context, brandId);
    const paymentAccountId = s.payment_account_id ?? brandAccount ?? null;
    if (paymentAccountId === null) continue;
    await changeAtProvider(context, paymentAccountId, resaleReferences(s), { ...terms, quantity: 1, from: 'renewal' }, { held: { kind: 'resale-subscription', id: s.id, subAccountId: s.sub_account_id, name: terms.name } });
  }
}

export async function brandPaymentAccount(context: ToolContext, brandId: string): Promise<string | null> {
  const listed = await context.tools.call('brands.list', {});
  if (!listed.ok) throw new ToolError(listed.error);
  return (listed.data as { brands: { id: string; paymentAccountId: string | null }[] }).brands.find((b) => b.id === brandId)?.paymentAccountId ?? null;
}

function cancelledNow(row: { status: string; created_at: Date }, interval: 'month' | 'year', now: number): { status: 'ended' | 'cancelling'; cancelAt: string | null } {
  if (row.status === 'pending') return { status: 'ended', cancelAt: null };
  const created = row.created_at.getTime();
  if (interval === 'month') return { status: 'cancelling', cancelAt: new Date(created + Math.ceil((now - created + 1) / MONTH_MS) * MONTH_MS).toISOString() };
  let years = 1;
  while (monthsAfter(created, 12 * years) <= now) years++;
  return { status: 'cancelling', cancelAt: new Date(monthsAfter(created, 12 * years)).toISOString() };
}

async function intervalOf(db: ClientBase, subAccountId: string, productKey: string): Promise<'month' | 'year'> {
  const priced = await one<{ interval: 'month' | 'year' }>(
    db,
    `SELECT p.interval FROM resale_prices p JOIN sub_accounts s ON s.brand_id = p.brand_id AND s.account_id = p.account_id
      WHERE p.account_id = tenancy.account_id() AND s.id = $1 AND p.product_key = $2`,
    [subAccountId, productKey],
  );
  return priced?.interval ?? 'month';
}

export function subscriptionChanged(context: ToolContext, s: { id: string; productKey: string; status: string; subAccountId: string }): void {
  context.activity.event({
    type: SUBSCRIPTION_CHANGED,
    schemaVersion: 1,
    subAccountId: s.subAccountId,
    recordKind: RESALE_KIND,
    recordId: s.id,
    data: { subscriptionId: s.id, productKey: s.productKey, status: s.status },
  });
}

async function endAt(context: ToolContext, db: ClientBase, id: string, cancelAt: string): Promise<void> {
  await scheduleEvent(db, { key: endKey(id), type: END_DUE, recordKind: RESALE_KIND, recordId: id, data: {}, at: cancelAt, now: context.now(), tool: END_TOOL });
}

export const resaleSubscriptionUndoTarget: RecordUndoTarget = {
  includes: [SUBSCRIPTION_RESUME],
  async lockVersion(db, place, id) {
    const row = await one<{ status: string; version: string }>(
      db,
      'SELECT status, version::text AS version FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 FOR UPDATE',
      [place.subAccountId, id],
    );
    return !row || row.status === 'ended' ? null : Number(row.version);
  },
  async mayUndo(context, place, id) {
    const row = await one<{ status: string; cancel_at: Date | null }>(dbOf(context), 'SELECT status, cancel_at FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2', [
      place.subAccountId,
      id,
    ]);
    if (row?.status === 'cancelling' && row.cancel_at !== null && row.cancel_at.getTime() <= context.now()) {
      throw invalid('entryId', 'This resold product has reached the end of the period it was paid for, so its cancel cannot be undone; buy it again instead.');
    }
  },
  async restore(db, place, id, state) {
    const back = (state ?? {}) as { status?: unknown; cancelAt?: unknown };
    const status = typeof back.status === 'string' && back.status !== 'cancelling' ? back.status : null;
    if (status === null) throw invalid('entryId', 'Only a cancel of a resold product is undone.');
    const row = await one<{ version: string }>(
      db,
      'UPDATE resale_subscriptions SET status = $3, cancel_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 RETURNING version::text AS version',
      [place.subAccountId, id, status],
    );
    return { version: Number(row?.version ?? 0) };
  },
  async describe(db, place, id) {
    const row = await one<{ status: string }>(db, 'SELECT status FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2', [place.subAccountId, id]);
    return row?.status === 'ended' ? 'it has ended, so buying it again starts a new subscription' : `it is ${row?.status ?? 'gone'}`;
  },
  async afterUndo(context, place, items) {
    const db = dbOf(context);
    for (const { recordId, was } of items) {
      if ((was as { status?: unknown } | null)?.status !== 'cancelling') continue;
      const row = await one<{ product_key: string; status: string; checkout_id: string | null; payment_account_id: string | null; provider_subscription_id: string | null }>(
        db,
        'SELECT product_key, status, checkout_id, payment_account_id, provider_subscription_id FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2',
        [place.subAccountId, recordId],
      );
      if (!row || row.status === 'cancelling' || row.status === 'ended') continue;
      await cancelEvents(db, endKey(recordId));
      const resumed = await resumeAtProvider(context, row.payment_account_id, resaleReferences({ id: recordId, checkout_id: row.checkout_id, provider_subscription_id: row.provider_subscription_id }));
      if (resumed === false) throw invalid('entryId', 'The payment provider no longer runs this subscription, so its cancel cannot be taken back; buy the product again instead.');
      if (place.subAccountId !== null) subscriptionChanged(context, { id: recordId, productKey: row.product_key, status: row.status, subAccountId: place.subAccountId });
    }
  },
};

export const resalePriceUndoTarget: RecordUndoTarget = {
  account: { module: 'reselling', action: 'manage-settings' },
  includes: [SUBSCRIPTION_CHANGE],
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM resale_prices WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state) {
    if (state === null) {
      const row = await one<{ version: string }>(
        db,
        'UPDATE resale_prices SET deleted_at = now(), version = version + 1 WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version',
        [id],
      );
      return { version: Number(row?.version ?? 0) };
    }
    return { version: await writePrice(db, id, state as PriceState) };
  },
  async afterUndo(context, _place, items) {
    const db = dbOf(context);
    for (const { recordId } of items) {
      const now = await one<{ product_key: string; brand_id: string; price: MoneyOut; interval: 'month' | 'year'; title: string | null }>(
        db,
        'SELECT product_key, brand_id, price, interval, title FROM resale_prices WHERE account_id = tenancy.account_id() AND id = $1 AND deleted_at IS NULL',
        [recordId],
      );
      if (!now) continue;
      const moved = await moveToNextPrice(db, now.product_key, now.brand_id, now.price);
      const name = now.title ?? PRODUCTS.find((p) => p.key === now.product_key)?.title ?? now.product_key;
      await nextPriceAtProvider(context, now.brand_id, moved, { name, price: now.price, interval: now.interval });
    }
  },
};

const ResaleProduct = z.object({
  key: z.string(),
  title: z.string(),
  ourPrice: Money.nullable(),
  prices: z.array(z.object({ brandId: Id, price: Money, interval: Interval })),
  clients: z.number().int().nullable(),
  subscription: z
    .object({ id: Id, status: z.enum(['pending', 'active', 'past-due', 'cancelling', 'ended']), price: Money, nextPrice: Money.nullable(), cancelAt: BoundedInstant.nullable() })
    .nullable(),
});

export function resellingTools(): AnyTool[] {
  const list = accountTool({
    name: 'reselling.products.list',
    forAgencies: true,
    title: 'List the products an Account can resell',
    description:
      "Each product we sell that the Account may resell, with our price to the Account, and each marketplace app it resells, with the Account's price per Brand and how many Sub-accounts hold it (clients). From a Sub-account session: only its own Brand's offer and price, never ours, and its own subscription, also to a product no longer offered.",
    input: z.object({}),
    output: z.object({ products: z.array(ResaleProduct) }),
    scope: 'either',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'reselling', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const sub = context.tenant.subAccountId;
      const brandId = sub === null ? null : (await loadClient(db, sub)).brandId;
      const prices = await rows<{ product_key: string; brand_id: string; price: MoneyOut; interval: 'month' | 'year' }>(
        db,
        'SELECT product_key, brand_id, price, interval FROM resale_prices WHERE account_id = tenancy.account_id() AND deleted_at IS NULL AND ($1::uuid IS NULL OR brand_id = $1) ORDER BY brand_id',
        [brandId],
      );
      const subs =
        sub === null
          ? []
          : await rows<{ id: string; product_key: string; status: 'pending' | 'active' | 'past-due' | 'cancelling' | 'ended'; price: MoneyOut; next_price: MoneyOut | null; cancel_at: Date | null }>(
              db,
              "SELECT id, product_key, status, price, next_price, cancel_at FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() ORDER BY status = 'ended', created_at DESC",
              [sub],
            );
      const apps = await rows<{ product_key: string; title: string }>(
        db,
        `SELECT DISTINCT ON (product_key) product_key, title FROM resale_prices
          WHERE account_id = tenancy.account_id() AND starts_with(product_key, $1) AND title IS NOT NULL
          ORDER BY product_key, deleted_at IS NOT NULL, deleted_at DESC`,
        [APP_PRODUCT],
      );
      const catalogue: { key: string; title: string; ourPrice: MoneyOut | null }[] = [...PRODUCTS, ...apps.map((a) => ({ key: a.product_key, title: a.title, ourPrice: null }))];
      const offered = (key: string): boolean => {
        const priced = prices.some((x) => x.product_key === key);
        if (sub === null) return priced || !key.startsWith(APP_PRODUCT);
        return priced || subs.some((s) => s.product_key === key);
      };
      const held =
        sub !== null
          ? new Map<string, number>()
          : new Map(
              (
                await rows<{ product_key: string; clients: number }>(
                  db,
                  "SELECT product_key, count(DISTINCT sub_account_id)::int AS clients FROM resale_subscriptions WHERE account_id = tenancy.account_id() AND status <> 'ended' AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) GROUP BY product_key",
                )
              ).map((r) => [r.product_key, r.clients]),
            );
      const products = catalogue.filter((p) => offered(p.key)).map((p) => {
        const own = subs.find((s) => s.product_key === p.key);
        return {
          key: p.key,
          title: p.title,
          ourPrice: sub === null ? p.ourPrice : null,
          clients: sub === null ? (held.get(p.key) ?? 0) : null,
          prices: prices.filter((x) => x.product_key === p.key).map((x) => ({ brandId: x.brand_id, price: x.price, interval: x.interval })),
          subscription: own ? { id: own.id, status: own.status, price: own.price, nextPrice: own.next_price, cancelAt: own.cancel_at?.toISOString() ?? null } : null,
        };
      });
      return { products };
    },
  });

  const price = accountTool({
    name: 'reselling.price.set',
    forAgencies: true,
    title: "Set the Account's price for a resold product",
    description: "The Account's price for a product it resells, per Brand. A change applies from each client's next billing period, which the payment provider that runs their subscriptions charges from then. Wallet top-ups cannot be resold.",
    input: z.object({ productKey: z.string(), brandId: Id, price: Money, interval: Interval.default('month') }),
    output: z.object({ productKey: z.string(), brandId: Id, price: Money, interval: Interval }),
    tables: ['resale_prices', 'resale_subscriptions'],
    actionClass: 'reversible',
    permission: { module: 'reselling', action: 'manage-settings' },
    includes: [PAYMENT_ACCOUNTS, SUBSCRIPTION_CHANGE],
    examples: [{ productKey: 'branded-app', brandId: EXAMPLE_ID, price: { amountMicros: 59_000_000, currency: 'USD' }, interval: 'month' }],
    handler: async (input, context) => {
      if (!PRODUCTS.some((p) => p.key === input.productKey)) {
        throw invalid('productKey', `${input.productKey} is not a product we sell, so it cannot be resold. Products that can be resold: ${PRODUCTS.map((p) => p.key).join(', ')}.`);
      }
      if (input.price.amountMicros < 0) throw invalid('price.amountMicros', 'A price cannot be negative.');
      const db = dbOf(context);
      await requireBrand(context, input.brandId, 'brandId');
      await requireSellingCurrency(context, input.brandId, input.price.currency, 'price.currency');
      const before = await one<{ id: string; price: MoneyOut; interval: 'month' | 'year'; version: string }>(
        db,
        'SELECT id, price, interval, version::text AS version FROM resale_prices WHERE account_id = tenancy.account_id() AND product_key = $1 AND brand_id = $2 AND deleted_at IS NULL FOR UPDATE',
        [input.productKey, input.brandId],
      );
      const next: PriceState = { productKey: input.productKey, brandId: input.brandId, price: input.price, interval: input.interval };
      if (before && sameValue(before.price, input.price) && before.interval === input.interval) return kept(context, next);
      const id = before?.id ?? derivedId('resale-price', context.tenant.accountId, input.productKey, input.brandId);
      const version = await writePrice(db, id, next);
      context.activity.change({
        recordKind: RESALE_PRICE_KIND,
        recordId: id,
        subAccountId: null,
        before: before ? json({ productKey: input.productKey, brandId: input.brandId, price: before.price, interval: before.interval }) : null,
        after: json(next),
        versionBefore: before ? Number(before.version) : null,
        versionAfter: version,
      });
      const moved = await moveToNextPrice(db, input.productKey, input.brandId, input.price);
      const title = PRODUCTS.find((p) => p.key === input.productKey)?.title ?? input.productKey;
      await nextPriceAtProvider(context, input.brandId, moved, { name: title, price: input.price, interval: input.interval });
      return next;
    },
  });

  const app = accountTool({
    name: 'reselling.apps.set',
    forAgencies: true,
    title: 'Offer or stop a resold marketplace app',
    description:
      "Only as part of marketplace.resale.set: offers a marketplace app to the Account's clients in a Brand as the resold product app:<developer app id>, at the Account's price, each month or year, or stops offering it there. A price change applies from each client's next billing period. Stopping takes it out of the Brand's offer: a client who bought it keeps it until its paid period ends; one not paid yet ends at once.",
    input: z.object({ developerAppId: Id, title: z.string().trim().min(1).max(200), brandId: Id, price: Money, interval: Interval, stop: z.boolean().optional() }),
    output: z.object({ productKey: z.string(), brandId: Id, price: Money, interval: Interval, reselling: z.boolean() }),
    tables: ['resale_prices', 'resale_subscriptions'],
    actionClass: 'reversible',
    permission: { module: 'reselling', action: 'manage-settings' },
    includes: [PAYMENT_ACCOUNTS, SUBSCRIPTION_CHANGE, SUBSCRIPTION_END, CANCEL],
    nestedIn: ['marketplace.resale.set'],
    examples: [{ developerAppId: EXAMPLE_ID, title: 'Calendar sync', brandId: EXAMPLE_ID, price: { amountMicros: 10_000_000, currency: 'USD' }, interval: 'month' }],
    handler: async (input, context) => {
      if (input.price.amountMicros < 0) throw invalid('price.amountMicros', 'A price cannot be negative.');
      const db = dbOf(context);
      const productKey = appProductKey(input.developerAppId);
      const stop = input.stop === true;
      await requireBrand(context, input.brandId, 'brandId');
      if (!stop) await requireSellingCurrency(context, input.brandId, input.price.currency, 'price.currency');
      const before = await one<{ id: string; price: MoneyOut; interval: 'month' | 'year'; title: string | null; version: string }>(
        db,
        'SELECT id, price, interval, title, version::text AS version FROM resale_prices WHERE account_id = tenancy.account_id() AND product_key = $1 AND brand_id = $2 AND deleted_at IS NULL FOR UPDATE',
        [productKey, input.brandId],
      );
      const out = { productKey, brandId: input.brandId, price: input.price, interval: input.interval, reselling: !stop };
      const stateOf = (row: NonNullable<typeof before>): PriceState => ({ productKey, brandId: input.brandId, price: row.price, interval: row.interval, ...(row.title === null ? {} : { title: row.title }) });
      if (stop) {
        if (!before) return kept(context, out);
        const gone = await one<{ version: string }>(
          db,
          'UPDATE resale_prices SET deleted_at = now(), version = version + 1 WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version',
          [before.id],
        );
        context.activity.change({
          recordKind: RESALE_PRICE_KIND,
          recordId: before.id,
          subAccountId: null,
          before: json(stateOf(before)),
          after: null,
          versionBefore: Number(before.version),
          versionAfter: Number(gone?.version ?? before.version),
        });
        await stopInBrand(context, db, productKey, input.brandId);
        return out;
      }
      const next: PriceState = { productKey, brandId: input.brandId, price: input.price, interval: input.interval, title: input.title };
      if (before && sameValue(before.price, input.price) && before.interval === input.interval && before.title === input.title) return kept(context, out);
      const id = before?.id ?? derivedId('resale-price', context.tenant.accountId, productKey, input.brandId);
      const version = await writePrice(db, id, next);
      context.activity.change({
        recordKind: RESALE_PRICE_KIND,
        recordId: id,
        subAccountId: null,
        before: before ? json(stateOf(before)) : null,
        after: json(next),
        versionBefore: before ? Number(before.version) : null,
        versionAfter: version,
      });
      const moved = await moveToNextPrice(db, productKey, input.brandId, input.price);
      await nextPriceAtProvider(context, input.brandId, moved, { name: input.title, price: input.price, interval: input.interval });
      return out;
    },
  });

  const end = accountTool({
    name: END_TOOL,
    title: 'End a cancelled resold product',
    description:
      "For the platform's timers only: at the end of the period a cancelled resold product was paid for, ends its subscription, so the product switches off in its Sub-account (a resold app is uninstalled there).",
    input: DueEvent,
    output: z.object({ id: Id.nullable(), ended: z.boolean() }),
    scope: 'sub-account',
    principals: ['system'],
    tables: ['resale_subscriptions'],
    actionClass: 'compensatable',
    undo: { none: 'Buying the product again starts a new subscription.' },
    permission: { module: 'reselling', action: 'manage-settings' },
    examples: [{ eventId: EXAMPLE_ID, type: END_DUE, recordKind: RESALE_KIND, recordId: EXAMPLE_ID, data: {}, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const none = () => kept(context, { id: input.recordId, ended: false });
      const sub = context.tenant.subAccountId;
      if (!(await takeDue(db, input.eventId)) || input.recordId === null || sub === null) return none();
      const client = await loadClient(db, sub, { lock: true, trash: true });
      const row = await one<{ product_key: string; status: string; cancel_at: Date | null; version: string }>(
        db,
        'SELECT product_key, status, cancel_at, version::text AS version FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 FOR UPDATE',
        [client.id, input.recordId],
      );
      if (!row || row.status !== 'cancelling' || row.cancel_at === null) return none();
      if (row.cancel_at.getTime() > context.now()) {
        await endAt(context, db, input.recordId, row.cancel_at.toISOString());
        return none();
      }
      const written = await one<{ version: string }>(
        db,
        "UPDATE resale_subscriptions SET status = 'ended', version = version + 1 WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 RETURNING version::text AS version",
        [client.id, input.recordId],
      );
      context.activity.change({
        recordKind: RESALE_KIND,
        recordId: input.recordId,
        before: json({ status: row.status }),
        after: json({ status: 'ended', cancelAt: row.cancel_at.toISOString() }),
        versionBefore: Number(row.version),
        versionAfter: Number(written?.version ?? row.version),
      });
      subscriptionChanged(context, { id: input.recordId, productKey: row.product_key, status: 'ended', subAccountId: client.id });
      return { id: input.recordId, ended: true };
    },
  });

  const subscribe = accountTool({
    name: 'reselling.subscribe',
    forAgencies: true,
    title: 'Buy a resold product',
    description:
      "A Sub-account's Admin buys a product the Account resells, paying the Account through its Brand's Payment account's checkout. The product switches on once the provider reports the payment.",
    input: z.object({ productKey: z.string() }),
    output: z.object({ id: Id, productKey: z.string(), status: z.enum(['pending', 'active']), price: Money, checkoutId: z.string(), checkoutUrl: z.url() }),
    scope: 'sub-account',
    tables: ['resale_subscriptions'],
    actionClass: 'compensatable',
    spends: { estimate: () => ({ amountMicros: 0, currency: 'USD', description: "A resold product's price, paid through a checkout." }) },
    permission: { module: 'reselling', action: 'manage-settings' },
    includes: ['brands.theme.get', SUBSCRIPTION_PAGE],
    examples: [{ productKey: 'branded-app' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const sub = context.tenant.subAccountId;
      if (sub === null) throw notFound();
      const client = await loadClient(db, sub);
      const offered = await one<{ price: MoneyOut; interval: 'month' | 'year'; title: string | null }>(db, 'SELECT price, interval, title FROM resale_prices WHERE account_id = tenancy.account_id() AND product_key = $1 AND brand_id = $2 AND deleted_at IS NULL', [
        input.productKey,
        client.brandId,
      ]);
      if (!offered) throw invalid('productKey', `${input.productKey} is not resold by the Account.`);
      if (notByAPerson(context) && (context.costEstimate?.amountMicros ?? 0) < offered.price.amountMicros) {
        throw new CostKnown({ ...offered.price, description: `${input.productKey}, each month` });
      }
      const theme = await context.tools.call('brands.theme.get', {});
      if (!theme.ok) throw new ToolError(theme.error);
      const made = { id: randomUUID(), host: (theme.data as { appHost: string }).appHost };
      const id = uuidv7();
      const page = await providerPageOn(context, {
        paymentAccountId: null,
        reference: { kind: 'checkout', id: made.id },
        name: offered.title ?? PRODUCTS.find((p) => p.key === input.productKey)?.title ?? input.productKey,
        price: offered.price,
        quantity: 1,
        interval: offered.interval,
        trialDays: 0,
        setupFee: null,
        firstChargeAt: null,
        coupon: undefined,
        email: null,
        returnUrl: `https://${made.host}/`,
      });
      await db.query(
        "INSERT INTO resale_subscriptions (sub_account_id, account_id, id, product_key, status, price, checkout_id, payment_account_id) VALUES ($1, tenancy.account_id(), $2, $3, 'pending', $4, $5, $6)",
        [sub, id, input.productKey, JSON.stringify(offered.price), made.id, page.paymentAccountId],
      );
      context.activity.change({
        recordKind: RESALE_KIND,
        recordId: id,
        before: null,
        after: json({ productKey: input.productKey, status: 'pending', price: offered.price }),
        versionBefore: null,
        versionAfter: 1,
      });
      return { id, productKey: input.productKey, status: 'pending' as const, price: offered.price, checkoutId: made.id, checkoutUrl: pageOrRefuse(context, page.url, page.paymentAccountId) };
    },
  });

  const cancel = accountTool({
    name: CANCEL,
    title: 'Cancel a resold product',
    description:
      "Cancels a Sub-account's resold product at the end of its billing period; one not paid yet ends now. Undone before that end, it renews as before, at the payment provider that runs it too.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, status: z.enum(['cancelling', 'ended']), cancelAt: BoundedInstant.nullable() }),
    scope: 'sub-account',
    tables: ['resale_subscriptions'],
    actionClass: 'reversible',
    permission: { module: 'reselling', action: 'manage-settings' },
    includes: [SUBSCRIPTION_END],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const sub = context.tenant.subAccountId;
      if (sub === null) throw notFound();
      const row = await one<{ product_key: string; status: string; created_at: Date; cancel_at: Date | null; checkout_id: string | null; payment_account_id: string | null; provider_subscription_id: string | null; version: string }>(
        db,
        'SELECT product_key, status, created_at, cancel_at, checkout_id, payment_account_id, provider_subscription_id, version::text AS version FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 FOR UPDATE',
        [sub, input.id],
      );
      if (!row) throw notFound();
      if (row.status === 'ended' || row.status === 'cancelling') return kept(context, { id: input.id, status: row.status === 'ended' ? ('ended' as const) : ('cancelling' as const), cancelAt: row.cancel_at?.toISOString() ?? null });
      const { status, cancelAt: at } = cancelledNow(row, await intervalOf(db, sub, row.product_key), context.now());
      const updated = await one<{ version: string }>(
        db,
        'UPDATE resale_subscriptions SET status = $3, cancel_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 RETURNING version::text AS version',
        [sub, input.id, status, at],
      );
      context.activity.change({
        recordKind: RESALE_KIND,
        recordId: input.id,
        before: json({ status: row.status }),
        after: json({ status, cancelAt: at }),
        versionBefore: Number(row.version),
        versionAfter: Number(updated?.version ?? 0),
      });
      if (at !== null) await endAt(context, db, input.id, at);
      await endAtProvider(context, row.payment_account_id, resaleReferences({ id: input.id, checkout_id: row.checkout_id, provider_subscription_id: row.provider_subscription_id }), status === 'cancelling');
      subscriptionChanged(context, { id: input.id, productKey: row.product_key, status, subAccountId: sub });
      return { id: input.id, status, cancelAt: at };
    },
  });

  return [list, price, app, subscribe, cancel, end];
}

async function stopInBrand(context: ToolContext, db: ClientBase, productKey: string, brandId: string): Promise<void> {
  const running = await rows<{ sub_account_id: string; id: string; live: boolean }>(
    db,
    `SELECT r.sub_account_id, r.id, tenancy.sub_account_live(r.account_id, r.sub_account_id) AS live
       FROM resale_subscriptions r JOIN sub_accounts s ON s.id = r.sub_account_id AND s.account_id = r.account_id
      WHERE r.account_id = tenancy.account_id() AND s.brand_id = $2 AND r.product_key = $1 AND r.status IN ('pending', 'active', 'past-due')
      ORDER BY r.sub_account_id, r.id`,
    [productKey, brandId],
  );
  for (const found of running) {
    if (!found.live) {
      await endInTrash(context, db, brandId, found.sub_account_id, found.id);
      continue;
    }
    const done = await context.tools.call(CANCEL, { id: found.id }, { subAccountId: found.sub_account_id, key: found.id });
    if (!done.ok) throw new ToolError(done.error);
  }
}

async function endInTrash(context: ToolContext, db: ClientBase, brandId: string, subAccountId: string, id: string): Promise<void> {
  const client = await loadClient(db, subAccountId, { lock: true, trash: true });
  const row = await one<{ product_key: string; status: string; checkout_id: string | null; payment_account_id: string | null; provider_subscription_id: string | null; version: string }>(
    db,
    'SELECT product_key, status, checkout_id, payment_account_id, provider_subscription_id, version::text AS version FROM resale_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 FOR UPDATE',
    [client.id, id],
  );
  if (!row || row.status === 'ended' || row.status === 'cancelling') return;
  const at = new Date(context.now()).toISOString();
  const updated = await one<{ version: string }>(
    db,
    "UPDATE resale_subscriptions SET status = 'ended', cancel_at = $3, version = version + 1 WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND id = $2 RETURNING version::text AS version",
    [client.id, id, at],
  );
  context.activity.change({
    recordKind: RESALE_KIND,
    recordId: id,
    subAccountId: client.id,
    before: json({ status: row.status }),
    after: json({ status: 'ended', cancelAt: at }),
    versionBefore: Number(row.version),
    versionAfter: Number(updated?.version ?? row.version),
  });
  const paymentAccountId = row.payment_account_id ?? (await brandPaymentAccount(context, brandId));
  if (paymentAccountId !== null) await endAtProvider(context, paymentAccountId, resaleReferences({ id, checkout_id: row.checkout_id, provider_subscription_id: row.provider_subscription_id }), false);
  subscriptionChanged(context, { id, productKey: row.product_key, status: 'ended', subAccountId: client.id });
}
