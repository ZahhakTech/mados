// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { INVOICE_TIMELINE, invoiceTimeline } from './timeline.ts';
import { checkPaymentsMerge, followPaymentsMerge, mergeUndoTargets } from './merge.ts';
import { registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { LinkHost } from '@mados/shared';
import type { Pool } from 'pg';
import { couponUndoTarget } from './coupons.ts';
import { type Deps, buyerLoggedAs, undoTargets } from './common.ts';
import type { PaymentProvider } from './providers.ts';
import { invoicePages } from './pages.ts';
import { PRODUCT_KIND, productHooks, productPartUndoTarget, productUndoTarget } from './records.ts';
import { accountTools } from './tools/accounts.ts';
import { cardLinkTools } from './tools/card-links.ts';
import { checkTools } from './tools/checks.ts';
import { subscriptionCheckoutTools } from './tools/subscription-checkouts.ts';
import { catalogueTools } from './tools/catalogue.ts';
import { manualMethodTools } from './tools/manual-methods.ts';
import { checkoutThemeTools } from './tools/checkout-theme.ts';
import { processingFeeTools } from './tools/processing-fees.ts';
import { productCopyTools } from './tools/product-copy.ts';
import { providerImportTools } from './tools/provider-import.ts';
import { PRODUCT_IMPORT, productImportOwner, productImportTools, productImportUndoTarget } from './tools/product-csv.ts';
import { documentTools } from './tools/documents.ts';
import { estimateTools } from './tools/estimates.ts';
import { eventTools } from './tools/events.ts';
import { invoiceTemplateTools } from './tools/invoice-templates.ts';
import { INVOICE_FILES, invoiceFileOwner, invoiceTools } from './tools/invoices.ts';
import { listTools } from './tools/lists.ts';
import { receiptTools } from './tools/receipts.ts';
import { productReviewTools } from './tools/product-reviews.ts';
import { moneyTools } from './tools/money-tools.ts';
import { payoutTools } from './tools/payouts.ts';
import { historyTools } from './tools/history.ts';
import { EXPORT_OWNER, buyerRowsSeen, exportFileOwner, salesTools } from './tools/sales.ts';
import { subscriptionTools, subscriptionUndoTarget } from './tools/subscriptions.ts';
import { terminalTools } from './tools/terminal.ts';

export interface PaymentsOptions {
  pools: { app: Pool; migrator?: Pool };
  providers: readonly PaymentProvider[];
  payOrigin?: string;
  linkHost?: LinkHost;
  files?: FilePut;
  media?: (url: string) => Promise<Response | null>;
  sellingAccount?: (accountId: string, subAccountId: string) => Promise<string | null>;
}

export interface PaymentsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  pages: { fetch(request: Request): Promise<Response> } | null;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

export function createPayments(options: PaymentsOptions): PaymentsModule {
  const deps: Deps = {
    providers: new Map(options.providers.map((p) => [p.id, p])),
    payOrigin: options.payOrigin ?? 'https://pay.mados.example',
    linkHost: options.linkHost ?? null,
    files: options.files ?? null,
    media: options.media,
    sellingAccount: options.sellingAccount ?? (() => Promise.resolve(null)),
    async providerAccountOf(paymentAccountId) {
      const migrator = options.pools.migrator;
      if (!migrator) return null;
      const { rows } = await migrator.query<{ provider_account_id: string }>(
        "SELECT provider_account_id FROM payments.accounts WHERE id = $1 AND sub_account_id IS NULL AND deleted_at IS NULL AND status = 'ready'",
        [paymentAccountId],
      );
      return rows[0]?.provider_account_id ?? null;
    },
    async accountPaymentAccount(accountId, paymentAccountId, includeUnavailable = false) {
      const migrator = options.pools.migrator;
      if (!migrator) return null;
      const { rows } = await migrator.query<{ provider: string; provider_account_id: string; ready: boolean }>(
        `SELECT provider, provider_account_id, (deleted_at IS NULL AND status = 'ready') AS ready
           FROM payments.accounts WHERE account_id = $1 AND id = $2 AND sub_account_id IS NULL
            AND ($3 OR (deleted_at IS NULL AND status = 'ready'))`,
        [accountId, paymentAccountId, includeUnavailable],
      );
      const row = rows[0];
      return row ? { provider: row.provider, providerAccountId: row.provider_account_id, ready: row.ready } : null;
    },
    async recordSaleCharge(c) {
      const migrator = options.pools.migrator;
      if (!migrator) throw new Error('an Account sale needs the migration pool to record its charge');
      await migrator.query(
        `INSERT INTO payments.account_sale_charges (account_id, payment_account_id, provider_payment_id, buyer_account_id, reference, amount, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [c.sellerAccountId, c.paymentAccountId, c.providerPaymentId, c.buyerAccountId, c.reference, String(c.amountMicros), c.currency],
      );
    },
    async saleChargeFailed(c) {
      const migrator = options.pools.migrator;
      if (!migrator) return false;
      const { rows } = await migrator.query(
        `SELECT 1 FROM payments.account_sale_charges c
           JOIN payments.account_sales s
             ON s.account_id = c.account_id AND s.counterparty_account_id = c.buyer_account_id AND s.direction = 'sold' AND s.reference = c.reference
          WHERE c.account_id = $1 AND c.payment_account_id = $2 AND c.provider_payment_id = $3 AND s.status = 'failed'`,
        [c.sellerAccountId, c.paymentAccountId, c.providerPaymentId],
      );
      return rows.length > 0;
    },
  };
  const tools = [
    ...accountTools(deps),
    ...eventTools(deps, options.pools),
    ...catalogueTools(deps),
    ...productCopyTools(),
    ...providerImportTools(deps),
    ...productImportTools(deps),
    ...invoiceTools(deps),
    ...estimateTools(deps),
    ...invoiceTemplateTools(),
    ...salesTools(deps),
    ...checkTools(deps),
    ...subscriptionCheckoutTools(deps),
    ...subscriptionTools(deps),
    ...moneyTools(deps),
    ...manualMethodTools(deps),
    ...checkoutThemeTools(),
    ...processingFeeTools(deps),
    ...payoutTools(deps),
    ...historyTools(),
    ...cardLinkTools(deps),
    ...documentTools(deps),
    ...terminalTools(deps),
    ...listTools(deps),
    ...receiptTools(deps),
    ...productReviewTools(deps),
  ];
  registerKindHooks(PRODUCT_KIND, productHooks);
  registerKindHooks(INVOICE_TIMELINE, { timeline: invoiceTimeline, merged: followPaymentsMerge, mergeCheck: checkPaymentsMerge });
  registerKindHooks('checkout', { seesObjects: buyerRowsSeen('checkout'), loggedAs: buyerLoggedAs });
  registerKindHooks('gift-card', { seesObjects: buyerRowsSeen('gift-card'), loggedAs: buyerLoggedAs });
  const migrator = options.pools.migrator;
  return {
    tools,
    undoTargets: mergeUndoTargets({ ...undoTargets(), coupon: couponUndoTarget, [PRODUCT_KIND]: productUndoTarget, price: productPartUndoTarget('price'), variant: productPartUndoTarget('variant'), subscription: subscriptionUndoTarget, [PRODUCT_IMPORT]: productImportUndoTarget }),
    pages: migrator ? invoicePages(migrator) : null,
    fileOwners: { [EXPORT_OWNER]: exportFileOwner, [INVOICE_FILES]: invoiceFileOwner, [PRODUCT_IMPORT]: productImportOwner },
  };
}

export { FAKE_SECRET, FAKE_TAX_BPS, ProviderRefusal, fakeProvider, holdMoneyCallsBy, parseEvent, type ChargeRequest, type FakeCardSaved, type FakeCharged, type FakePaymentsLike, type FakePayoutAsked, type FakeSubscription, type PaymentMethodKind, type PaymentProvider, type ProviderEvent, type SavedCardDetails, type TaxAddress } from './providers.ts';
export { connectionRef, eventPaymentAccount } from './tools/events.ts';
export { clientCards, type ClientCardsOptions } from './client-cards.ts';
export { PAYMENTS_ALWAYS, PAYMENTS_FOR_A_BROWSER, PAYMENT_EVENT, PLATFORM_PAYMENT_ACCOUNT, openOwnBusiness, ownBusinessPayments, paymentAccountOf, paymentsSeam, relayPaymentEvents, relayPaymentProvider, servedPayments, type RelayPaymentEventsOptions, type RelayPaymentsOptions, type RelayedPaymentEvent, type RelayedPayments } from './relay.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
