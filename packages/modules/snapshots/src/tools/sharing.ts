// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { callerHere, CallFailed } from '@mados/copying';
import { dbOf, forbidden, invalid, lockKey, notFound } from '@mados/record-core';
import { linkOrigin, type LinkHost } from '@mados/shared';
import { appLink, fixPage, kept, NeedsPerson, notByAPerson, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { EXAMPLE_ID, MODULE, snapshotTool } from '../define.ts';
import { Id, Instant, Money, ShareLink, Snapshot } from '../schemas.ts';
import { liveSnap, snapOut, versionOf } from '../snapshot.ts';
import {
  LINK_KIND,
  PURCHASE_KIND,
  SNAPSHOT_KIND,
  VERSION_KIND,
  linksOf,
  loadLink,
  loadSnap,
  loadVersion,
  loadVersions,
  lockedPurchase,
  paymentFailed,
  purchaseStatus,
  logRow,
  saveLink,
  savePurchase,
  saveSnap,
  saveVersion,
  sharedByToken,
  type Link,
  type Purchase,
  type Shared,
  type Snap,
} from '../store.ts';
import { accountMay, originsReached, requireOrigin } from './reach.ts';

export interface SharingOptions {
  linkOrigin: string;
  linkHost: LinkHost | null;
}

const statusOf = (link: Pick<Link, 'status' | 'expiresAt'>, now: number): 'active' | 'revoked' | 'expired' =>
  link.status === 'revoked' ? 'revoked' : link.expiresAt !== null && Date.parse(link.expiresAt) <= now ? 'expired' : 'active';

function closed(shared: Pick<Shared, 'status' | 'expiresAt' | 'gone'>, now: number): string | null {
  const status = statusOf(shared, now);
  if (status === 'revoked') return 'This link was revoked by the Account that shared it, so it no longer works.';
  if (status === 'expired') return 'This link expired, so it no longer works. Ask for a new one.';
  if (shared.gone) return 'The Snapshot this link shared was deleted, so it no longer works.';
  return null;
}

async function importShared(context: ToolContext, shared: Shared, kind: 'shared' | 'purchased'): Promise<Snap> {
  const db = dbOf(context);
  const { items, bindings, counts, content } = shared;
  if (items === null || bindings === null || counts === null || content === null) throw invalid('token', 'This link does not share its Snapshot with this Account.');
  const snap = await saveSnap(db, { id: uuidv7(), name: shared.snapshotName, latestVersion: 1, sourceKind: kind, sourceName: shared.accountName, protected: shared.protected, deletedAt: null });
  const version = await saveVersion(db, {
    id: uuidv7(),
    snapshotId: snap.id,
    version: 1,
    fromSubAccountId: null,
    choice: [],
    items,
    bindings,
    counts,
    content,
    deletedAt: null,
  });
  logRow(context, SNAPSHOT_KIND, null, snap);
  logRow(context, VERSION_KIND, null, version);
  return snap;
}

async function requireOwnLinkOrigin(context: ToolContext, shared: Shared): Promise<void> {
  if (shared.accountId !== context.tenant.accountId) return;
  const db = dbOf(context);
  const link = await loadLink(db, shared.linkId);
  const snap = link ? await loadSnap(db, link.snapshotId, { trash: true }) : null;
  if (!link || !snap) return;
  const version = await loadVersion(db, snap.id, link.version ?? snap.latestVersion);
  await requireOrigin(context, snap.name, version ? [version] : [], 'import it');
}

const PurchaseOut = z.object({ status: z.enum(['paid', 'pending']), paymentId: z.string().nullable(), snapshot: Snapshot.nullable(), check: z.object({ url: z.string() }).optional() });
type PurchaseOut = z.input<typeof PurchaseOut>;

const attentionKey = (purchaseId: string): string => `snapshot-purchase:${purchaseId}`;

async function completePurchase(context: ToolContext, purchase: Purchase): Promise<PurchaseOut | null> {
  const db = dbOf(context);
  const shared = await sharedByToken(db, purchase.linkToken);
  if (shared === null || shared.content === null) return null;
  const snap = await importShared(context, shared, 'purchased');
  const bought = await savePurchase(db, { ...purchase, status: 'paid', snapshotId: snap.id });
  logRow(context, PURCHASE_KIND, purchase, bought);
  const notify =
    purchase.boughtBy === null
      ? {}
      : { notify: { userIds: [purchase.boughtBy], kind: 'record.changed', title: `${shared.snapshotName} was imported`, body: `The Snapshot you bought from ${shared.accountName} is in your Snapshots now.`, recordId: snap.id } };
  context.activity.event({
    type: 'snapshots.purchase.imported',
    schemaVersion: 1,
    subAccountId: null,
    data: { purchaseId: purchase.id, snapshotId: snap.id, attentionResolved: attentionKey(purchase.id), ...notify },
  });
  return { status: 'paid', paymentId: purchase.paymentId, snapshot: await snapOut(context, snap) };
}

async function standing(context: ToolContext, purchase: Purchase): Promise<PurchaseOut> {
  const snap = purchase.status === 'paid' && purchase.snapshotId !== null ? await loadSnap(dbOf(context), purchase.snapshotId) : null;
  return kept(context, { status: purchase.status === 'paid' ? 'paid' : 'pending', paymentId: purchase.paymentId, snapshot: snap ? await snapOut(context, snap) : null });
}

async function cannotPay(context: ToolContext): Promise<string | null> {
  const checked = await context.checkFor?.({ tool: 'snapshots.purchase', permission: { module: 'payments', action: 'create' } });
  return checked?.outcome === 'deny' ? `Buying a Snapshot pays its seller, which needs the right to create in Payments. ${checked.reason}` : null;
}

interface PaymentAccountOut {
  canTakePayments?: boolean;
}

export function sharingTools(options: SharingOptions): AnyTool[] {
  const originOf = (context: ToolContext) =>
    linkOrigin(options.linkHost, { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId, brandId: context.tenant.brandId }, options.linkOrigin);
  const linkOut = (link: Link, now: number, origin: string) => ({
    id: link.id,
    snapshotId: link.snapshotId,
    version: link.version,
    url: appLink(origin, `/snapshots/shared/${link.token}`),
    token: link.token,
    expiresAt: link.expiresAt,
    protected: link.protected,
    price: link.price,
    status: statusOf(link, now),
  });

  const create = snapshotTool({
    name: 'snapshots.share-links.create',
    forAgencies: true,
    notShownOnce: ['token'] ,
    title: 'Share or sell a Snapshot by link',
    description:
      "Makes a link that lets other Accounts import a copy of a Snapshot version (the latest unless named). It can expire, and protected copies can be applied but never shared on or exported. A Snapshot made from a Sub-account outside your reach cannot be shared. With a price, buyers pay through the Account's Payment account before the copy is imported; pricing needs the right to manage settings in Snapshots and a working Payment account.",
    input: z.object({ id: Id, version: z.number().int().optional(), expiresAt: Instant.optional(), protected: z.boolean().optional(), price: Money.optional() }),
    output: ShareLink,
    tables: ['snapshot_share_links'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'export' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const snap = await liveSnap(context, input.id);
      if (snap.protected) throw forbidden(`${snap.name} was shared with this Account protected, so it cannot be shared on.`, 'It can still be applied with snapshots.apply; only the Account that shared it can share it by link.');
      const pinned = await versionOf(context, snap, input.version);
      await requireOrigin(context, snap.name, [pinned], 'share it');
      const { version } = pinned;
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= context.now()) throw invalid('expiresAt', 'A link cannot expire in the past.');
      if (input.price !== undefined) {
        if (!(await accountMay(context, MODULE, 'manage-settings'))) throw forbidden('Putting a price on a Snapshot needs the right to manage settings in Snapshots.');
        if (input.price.amountMicros < 0) throw invalid('price', 'A price cannot be below zero.');
        if (!(await canSell(context))) throw invalid('price', 'There is no working Payment account to take the payments: connect a Payment account for the Account first.');
      }
      const link = await saveLink(dbOf(context), {
        id: uuidv7(),
        snapshotId: snap.id,
        version,
        token: randomBytes(24).toString('base64url'),
        expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
        protected: input.protected ?? false,
        price: input.price ?? null,
        status: 'active',
      });
      logRow(context, LINK_KIND, null, link);
      return linkOut(link, context.now(), await originOf(context));
    },
  });

  async function canSell(context: ToolContext): Promise<boolean> {
    try {
      const out = await callerHere(context).call<{ accounts: PaymentAccountOut[] }>('payments.accounts.list', {});
      return out.accounts.some((a) => a.canTakePayments === true);
    } catch (error) {
      if (error instanceof CallFailed) return false;
      throw error;
    }
  }

  const revoke = snapshotTool({
    name: 'snapshots.share-links.revoke',
    endsAccess: { journaled: 'snapshots.share-link.revoked' },
    notShownOnce: ['token'],
    title: 'Revoke a share link',
    description: "Stops a share link from importing new copies. Copies already imported or applied stay as they are. A Snapshot made from a Sub-account outside your reach has its links revoked by someone who reaches it.",
    input: z.object({ id: Id }),
    output: ShareLink,
    tables: ['snapshot_share_links'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'export' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await loadLink(db, input.id, true);
      if (!before) throw notFound();
      const snap = await loadSnap(db, before.snapshotId, { trash: true });
      if (snap) await requireOrigin(context, snap.name, await loadVersions(db, snap.id, true), 'revoke its links');
      if (before.status === 'revoked') return kept(context, linkOut(before, context.now(), await originOf(context)));
      const after = await saveLink(db, { ...before, status: 'revoked' });
      logRow(context, LINK_KIND, before, after);
      context.activity.event({ type: 'snapshots.share-link.revoked', schemaVersion: 1, subAccountId: null, recordKind: LINK_KIND, recordId: after.id, data: { linkId: after.id } });
      return linkOut(after, context.now(), await originOf(context));
    },
  });

  const list = snapshotTool({
    name: 'snapshots.share-links.list',
    title: "List a Snapshot's share links",
    description:
      "Use this to list a Snapshot's share links that are not revoked, newest first. Each has its version, price (null: free), whether its copies are protected, its status (active or expired), when it expires and when it was made, with its url to copy. Revoke one with snapshots.share-links.revoke; a revoked link opens nothing and is no longer listed. Of a Snapshot made from a Sub-account outside your reach, the url and token are null.",
    input: z.object({ id: Id }),
    output: z.object({ links: z.array(ShareLink.extend({ url: z.url().nullable(), token: z.string().nullable(), createdAt: Instant })) }),
    bearer: { paths: ['links.token', 'links.url'], right: 'export' },
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'export' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const snap = await loadSnap(dbOf(context), input.id);
      if (!snap) throw notFound();
      const now = context.now();
      const origin = await originOf(context);
      const hidden = !(await originsReached(context, await loadVersions(dbOf(context), snap.id, true)));
      return {
        links: (await linksOf(dbOf(context), snap.id)).map((l) => ({ ...linkOut(l, now, origin), ...(hidden ? { url: null, token: null } : {}), createdAt: l.createdAt })),
      };
    },
  });

  const importIt = snapshotTool({
    name: 'snapshots.import',
    title: 'Import a shared Snapshot',
    description:
      "Imports a copy of the Snapshot another Account shared by link into this Account's Snapshots, recorded with where it came from. A priced link is bought with snapshots.purchase. A link of this Account's own imports only for someone who reaches the Sub-account its Snapshot was made from.",
    input: z.object({ token: z.string().min(1) }),
    output: Snapshot,
    tables: ['snapshots', 'snapshot_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ token: 'example-token' }],
    handler: async (input, context) => {
      const shared = await sharedByToken(dbOf(context), input.token);
      if (!shared) throw notFound();
      await requireOwnLinkOrigin(context, shared);
      const why = closed(shared, context.now());
      if (why) throw invalid('token', why);
      if (shared.price !== null) throw invalid('token', 'This Snapshot is for sale: buy it with snapshots.purchase.');
      return snapOut(context, await importShared(context, shared, 'shared'));
    },
  });

  const shared = snapshotTool({
    name: 'snapshots.shared.get',
    title: 'Read what a share link offers',
    description:
      "Use this to see what a Snapshot share link from another Account offers, by its token, before importing or buying it. It answers the Snapshot's and the sharing Account's names, its price (null: free, imported with snapshots.import), whether its copies are protected, whether the link still opens, how this Account's purchase of it stands (null: not bought, or its payment failed, so it can be bought again), and mayPay: whether your Role may pay for it (create in Payments, which snapshots.purchase needs beyond its own right). For a priced link still open and not bought yet that you may pay for, fieldsUrl is the seller's payment provider's own card fields, to show in a frame: the page asks the frame for a token (the CARD_FIELDS_* messages of @mados/shared) and gives it to snapshots.purchase as its card. The card number never reaches us.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({
      snapshotName: z.string(),
      accountName: z.string(),
      price: Money.nullable(),
      protected: z.boolean(),
      status: z.enum(['active', 'revoked', 'expired', 'gone']),
      purchase: z.enum(['paid', 'pending']).nullable(),
      mayPay: z.boolean(),
      fieldsUrl: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ token: 'example-token' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const found = await sharedByToken(db, input.token);
      if (!found) throw notFound();
      const status = found.gone ? ('gone' as const) : statusOf(found, context.now());
      const bought = found.price === null ? null : await purchaseStatus(db, input.token, found);
      const purchase = bought === 'paid' || bought === 'pending' ? bought : null;
      const mayPay = (await cannotPay(context)) === null;
      let fieldsUrl: string | null = null;
      if (found.price !== null && status === 'active' && purchase === null && mayPay && found.accountId !== context.tenant.accountId) {
        try {
          fieldsUrl = (await callerHere(context).call<{ url: string | null }>('payments.card-fields.get', { sellerAccountId: found.accountId })).url;
        } catch (error) {
          if (!(error instanceof CallFailed)) throw error;
        }
      }
      return { snapshotName: found.snapshotName, accountName: found.accountName, price: found.price, protected: found.protected, status, purchase, mayPay, fieldsUrl };
    },
  });

  const purchase = snapshotTool({
    name: 'snapshots.purchase',
    calls: ['payments.account-sales.charge'],
    title: 'Buy a Snapshot',
    description:
      "Buys a Snapshot another Account sells by link, paying its price through the seller's Payment account with the card given: a token from the seller's provider's own card fields, which snapshots.shared.get answers as fieldsUrl. It answers pending until the payment provider reports the payment (with `check`, the page of the buyer's own bank check when their bank asks for it first, to show in a frame); then the platform imports the copy into this Account's Snapshots by itself, and tells whoever bought it. Buying the same link again never charges again: it answers the purchase as it stands. A purchase whose payment failed (the bank's check failed or was called off, as the provider reports it) is declined, and buying again charges the card given. It needs create in Payments beyond its own right, and says so before anything is charged. An agent needs a person's approval to buy.",
    input: z.object({ token: z.string().min(1), card: z.string() }),
    output: PurchaseOut,
    tables: ['snapshot_purchases', 'snapshots', 'snapshot_versions'],
    actionClass: 'compensatable',
    permission: { module: MODULE, action: 'create' },
    examples: [{ token: 'example-token', card: 'tok_visa' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      await lockKey(db, 'snapshots.purchase', context.tenant.accountId, input.token);
      const shared = await sharedByToken(db, input.token);
      if (!shared) throw notFound();
      await requireOwnLinkOrigin(context, shared);
      const earlier = await lockedPurchase(db, { token: input.token });
      if (earlier) {
        if (earlier.status !== 'pending') return standing(context, earlier);
        const imported = await completePurchase(context, earlier);
        if (imported) return imported;
        if (!paymentFailed(earlier, shared)) return standing(context, earlier);
        logRow(context, PURCHASE_KIND, earlier, await savePurchase(db, { ...earlier, status: 'declined' }));
      }
      const why = closed(shared, context.now());
      if (why) throw invalid('token', why);
      if (shared.price === null) throw invalid('token', 'This Snapshot is shared for free: import it with snapshots.import.');
      if (notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('money-above-cap', `Buying ${shared.snapshotName} spends money, so a person must approve it.`, undefined, { ...shared.price, description: shared.snapshotName });
      }
      const unpaid = await cannotPay(context);
      if (unpaid) throw invalid('token', unpaid);
      const purchaseId = uuidv7();
      let paid: { status: 'paid' | 'pending'; providerPaymentId: string; check?: { url: string } };
      try {
        paid = await callerHere(context).call('payments.account-sales.charge', {
          sellerAccountId: shared.accountId,
          amount: shared.price,
          card: input.card,
          description: shared.snapshotName,
          reference: `snapshot:${input.token}:${context.operationId ?? purchaseId}`,
        });
      } catch (error) {
        if (error instanceof CallFailed) {
          const declined = error.error.code === 'invalid_input' && (error.error.fields ?? []).some((f) => f.path === 'card');
          throw invalid(declined ? 'card' : 'token', declined ? `The card was declined: ${error.error.message}` : `The payment could not start: ${error.message}`);
        }
        throw error;
      }
      const pending = await savePurchase(db, { id: purchaseId, linkToken: input.token, sellerAccountId: shared.accountId, status: 'pending', paymentId: paid.providerPaymentId, snapshotId: null });
      logRow(context, PURCHASE_KIND, null, pending);
      return { status: 'pending' as const, paymentId: paid.providerPaymentId, snapshot: null, ...(paid.check ? { check: paid.check } : {}) };
    },
  });

  const complete = snapshotTool({
    name: 'snapshots.purchases.complete',
    title: 'Import a bought Snapshot',
    description:
      "For the platform's job only: once the payment provider reports a Snapshot sale paid, imports the copy into the buyer Account's Snapshots, completing the purchase it recorded, and tells whoever bought it. A purchase already imported is kept as it is.",
    input: z.object({ sellerAccountId: Id, paymentId: z.string().min(1) }),
    output: PurchaseOut,
    principals: ['system'],
    tables: ['snapshot_purchases', 'snapshots', 'snapshot_versions'],
    actionClass: 'compensatable',
    permission: { module: MODULE, action: 'create' },
    examples: [{ sellerAccountId: EXAMPLE_ID, paymentId: 'pay_example' }],
    handler: async (input, context) => {
      const bought = await lockedPurchase(dbOf(context), input);
      if (!bought) throw notFound();
      if (bought.status !== 'pending') return standing(context, bought);
      const done = await completePurchase(context, bought);
      if (!done) throw invalid('paymentId', 'The link does not open the Snapshot to this Account: the Snapshot or its version is gone.');
      return done;
    },
  });

  const stuck = snapshotTool({
    name: 'snapshots.purchases.stuck',
    title: 'Report a bought Snapshot that was not imported',
    description:
      "For the platform's job only: a Snapshot bought and paid for that could not be imported is raised in Needs attention, naming why. The payment is kept; buying it again with the same link imports it without charging again.",
    input: z.object({ sellerAccountId: Id, paymentId: z.string().min(1), reason: z.string().max(500) }),
    output: z.object({ raised: z.boolean() }),
    principals: ['system'],
    tables: ['snapshot_purchases'],
    actionClass: 'irreversible',
    undo: { none: 'The Needs attention item goes when the Snapshot is imported.' },
    permission: { module: MODULE, action: 'create' },
    examples: [{ sellerAccountId: EXAMPLE_ID, paymentId: 'pay_example', reason: 'The Snapshot was deleted.' }],
    handler: async (input, context) => {
      const bought = await lockedPurchase(dbOf(context), input);
      if (!bought || bought.status !== 'pending') return kept(context, { raised: false });
      context.activity.event({
        type: 'snapshots.purchase.stuck',
        schemaVersion: 1,
        subAccountId: null,
        data: {
          purchaseId: bought.id,
          attention: {
            key: attentionKey(bought.id),
            kind: 'snapshot-purchase',
            title: 'A bought Snapshot was not imported',
            detail: `The payment ${bought.paymentId ?? ''} went through, but the Snapshot could not be imported: ${input.reason} The payment is kept. Buy it again with the same link to import it; it is not charged again.`,
            about: { kind: 'snapshot-purchase', id: bought.id },
            fix: { label: 'Open Snapshots', tool: null, input: null, url: fixPage(null, 'snapshots') },
            right: { module: MODULE, action: 'create' },
          },
        },
      });
      return { raised: true };
    },
  });

  return [create, revoke, list, importIt, shared, purchase, complete, stuck];
}

export { ToolError };
