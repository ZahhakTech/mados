// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Place } from '@mados/record-core';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import {
  type AccountRow,
  type Deps,
  STAFF_AND_VISITORS,
  accountOf,
  canTakePayments,
  dbOf,
  invalid,
  logRow,
  notFound,
  one,
  payTool,
  payableOn,
  placeOf,
  providerOf,
  rows,
  salesAccount,
  SEND_MESSAGE,
  SMS_ESTIMATE,
  pageLinks,
  priceTexts,
  textsEstimate,
  sendToContact,
  snap,
  takeReferenced,
  eachOnce,
  lockUnder,
} from '../common.ts';
import { checkoutTheme } from '../checkout-theme.ts';
import type { ProviderEvent } from '../providers.ts';
import { CardLinkPage, Channel, EXAMPLE_ID, Id, Instant, SavedCard, SendResult, z } from '../schemas.ts';
import { type CardRow, cardOut, cardRow, subscriptionRow } from '../store.ts';
import { CARD_LINK_KIND, type CardLinkRow, agreeOnCardLink, businessName, confirmCardSetup, makeCardLink } from '../card-link-store.ts';
import { visibleContactOrMissing } from './invoices.ts';
import { subscriptionCardSaved } from './subscriptions.ts';

async function linkByToken(db: ClientBase, place: Place, token: string, lock = false): Promise<CardLinkRow | null> {
  return (
    (await one<CardLinkRow>(
      db,
      `SELECT * FROM payments.card_links WHERE sub_account_id = $1 AND account_id = $2 AND token = $3 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, token],
    )) ?? null
  );
}

async function staffSee(context: ToolContext, place: Place, row: CardLinkRow): Promise<void> {
  if (context.tenant.principal.kind !== 'visitor') await visibleContactOrMissing(context, place, row.contact_id, 'contact');
}

async function pageOut(context: ToolContext, deps: Deps, place: Place, row: CardLinkRow): Promise<z.output<typeof CardLinkPage>> {
  const db = dbOf(context);
  const card = row.card_id === null ? null : await cardRow(db, place, row.card_id);
  const account = card === null ? await accountOf(db, context.tenant, row.payment_account_id) : null;
  const fields = account !== null && canTakePayments(account) ? providerOf(deps, account.provider).cardFields({ providerAccountId: account.provider_account_id, setupId: row.provider_setup_id }) : null;
  return {
    business: await businessName(db, place),
    theme: await checkoutTheme(db, place),
    agreement: row.agreement_text,
    status: card !== null ? 'saved' : row.agreed_at !== null ? 'agreed' : 'open',
    fieldsUrl: fields?.url ?? null,
    card: card === null ? null : { brand: card.brand, last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year },
    expiresAt: row.expires_at.toISOString(),
  };
}

export function cardLinkTools(deps: Deps): AnyTool[] {
  const link = payTool({
    name: 'payments.card-links.create',
    title: 'Send a link to save a card',
    description:
      "Use this to get a card on file, or to change the card a running subscription is paid with (subscriptionId). Makes a link where a Contact saves a card for later charges, in the provider's hosted fields, agreeing to the wording shown (the agreement given, or the Sub-account's standard wording), and sends it by email or SMS when channels are given. The card is held at the Payment account named, or the one new sales use, and shows on the Contact once the provider confirms it. The link works for 29 days.",
    input: z.object({
      contactId: Id,
      channels: z.array(Channel).default([]),
      paymentAccountId: Id.optional(),
      agreement: z.string().trim().min(1).optional(),
      subscriptionId: Id.optional().describe("The Contact's running subscription the card is for: the card saved becomes its card, on its own Payment account, and pays it at once when it is past due."),
    }),
    output: z.object({ id: Id, url: z.string(), expiresAt: Instant, results: z.array(SendResult) }),
    tables: ['payments.card_links'],
    actionClass: 'irreversible',
    undo: { none: 'A link sent cannot be taken back; a card saved through it is removed with payments.cards.remove.' },
    action: 'edit',
    includes: [SEND_MESSAGE, SMS_ESTIMATE],
    spends: { estimate: (input, price) => textsEstimate(price, input.channels.includes('sms') ? 1 : 0, 'Texts through conversations.send') },
    examples: [{ contactId: EXAMPLE_ID, channels: ['email'] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId]);
      const contact = await visibleContactOrMissing(context, place, input.contactId, 'contact');
      let account: AccountRow | null;
      const subscription = input.subscriptionId === undefined ? null : await subscriptionRow(db, place, input.subscriptionId, { lock: true });
      if (input.subscriptionId !== undefined) {
        if (!subscription || subscription.contact_id !== input.contactId) throw invalid('subscriptionId', "That is not one of this Contact's subscriptions.");
        if (subscription.status === 'cancelled' || subscription.status === 'moving') throw invalid('subscriptionId', subscription.status === 'cancelled' ? 'That subscription is cancelled, so it takes no new card.' : 'That subscription is moving to another Payment account: its move link saves its card.');
        if (input.paymentAccountId !== undefined && input.paymentAccountId !== subscription.payment_account_id) throw invalid('paymentAccountId', 'A subscription keeps its card on the Payment account it renews on: leave paymentAccountId out, or move it with payments.subscriptions.move.');
      }
      if (subscription) account = await accountOf(db, context.tenant, subscription.payment_account_id);
      else if (input.paymentAccountId === undefined) account = await salesAccount(db, place);
      else {
        account = await accountOf(db, context.tenant, input.paymentAccountId);
        if (!account) throw notFound();
      }
      const business = await businessName(db, place);
      const textOf = (url: string) => (subscription ? `${business || 'We'} asked you to update the card your subscription is paid with. Add it here: ${url}` : `${business || 'We'} asked you to save a card for future payments. Save it here: ${url}`);
      if (input.channels.includes('sms') && contact.phone) await priceTexts(context, [{ contactId: contact.id, to: contact.phone, body: textOf((await pageLinks(deps, place)).card('x'.repeat(64))) }]);
      const { id, url, expiresAt } = await makeCardLink(context, deps, place, {
        contactId: input.contactId,
        account: payableOn(account),
        agreement: input.agreement ?? null,
        subscription: subscription ? { id: subscription.id, change: 'card' } : null,
      });
      const results: z.output<typeof SendResult>[] = [];
      for (const channel of eachOnce(input.channels)) {
        const to = channel === 'sms' ? contact.phone : contact.email;
        if (!to) {
          results.push({ channel, sent: false, reason: `${contact.name || 'The Contact'} has no ${channel === 'sms' ? 'phone' : 'email'}.` });
          continue;
        }
        const sent = await sendToContact(context, {
          contactId: contact.id,
          channel,
          to,
          subject: subscription ? 'Update the card for your subscription' : 'Save your card',
          body: textOf(url),
          action: { label: subscription ? 'Update your card' : 'Save your card', url },
          key: `${id}:${channel}`,
        });
        results.push({ channel, sent: sent.sent, reason: sent.reason });
      }
      if (results.length > 0 && !results.some((r) => r.sent)) throw invalid('channels', `The link was not sent: ${results.map((r) => r.reason).join(' ')}`);
      return { id, url, expiresAt: expiresAt.toISOString(), results };
    },
  });

  const page = payTool({
    name: 'payments.card-links.page',
    title: 'Open a link to save a card',
    description: "What a link to save a card shows: who asks, the wording the Contact agrees to, the provider's hosted card fields, and the card once the provider has confirmed it.",
    input: z.object({ token: z.string().min(1) }),
    output: CardLinkPage,
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    visitor: { token: (input) => ({ kind: CARD_LINK_KIND, value: input.token }) },
    examples: [{ token: 'card-link-token' }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await linkByToken(dbOf(context), place, input.token);
      if (!row) throw notFound();
      await staffSee(context, place, row);
      return pageOut(context, deps, place, row);
    },
  });

  const confirm = payTool({
    name: 'payments.card-links.confirm',
    title: 'Save a card through its link',
    description:
      "The Contact on a link to save a card agrees to the wording it shows and hands the card from the provider's hosted fields (their token, never a card number) to the provider, which checks it with the bank. The card is saved, with the agreement and its time, once the provider confirms it with its signed event. When the bank asks the Contact for its own check (3D Secure), it answers that check, which the page shows in a frame; the card is saved once they pass it. A card the provider refuses records nothing.",
    input: z.object({ token: z.string().min(1), card: z.string().min(1) }),
    output: CardLinkPage,
    tables: ['payments.card_links'],
    actionClass: 'irreversible',
    undo: { none: 'A card handed to the provider cannot be taken back; remove a saved card with payments.cards.remove.' },
    action: 'create',
    principals: STAFF_AND_VISITORS,
    visitor: { token: (input) => ({ kind: CARD_LINK_KIND, value: input.token }) },
    examples: [{ token: 'card-link-token', card: 'tok_fake_visa' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const found = await linkByToken(db, place, input.token);
      if (!found) throw notFound();
      const row = await lockUnder(context, place, 'card-link', found.id, () => linkByToken(db, place, input.token, true));
      if (!row) throw notFound();
      await staffSee(context, place, row);
      if (row.card_id !== null) return kept(context, await pageOut(context, deps, place, row));
      const account = await accountOf(db, context.tenant, row.payment_account_id);
      if (!account || !canTakePayments(account)) throw invalid('token', 'This link cannot save a card any more: its Payment account cannot take payments.');
      const before = await snap(db, 'card-link', place, row.id);
      await agreeOnCardLink(db, row.token);
      await logRow(context, 'card-link', place, row.id, before);
      const { check } = await confirmCardSetup(deps, account, row.provider_setup_id, input.card);
      const after = await linkByToken(db, place, input.token);
      if (!after) throw notFound();
      return { ...(await pageOut(context, deps, place, after)), check };
    },
  });

  const list = payTool({
    name: 'payments.cards.list',
    title: "List a Contact's saved cards",
    description:
      "A Contact's saved cards, oldest first, as their record shows them: brand, last four digits, expiry, the Payment account holding each, and the agreement to future charges with its time. Removed cards are left out.",
    input: z.object({ contactId: Id }),
    output: z.object({ cards: z.array(SavedCard) }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ contactId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      const cards = await rows<CardRow>(
        dbOf(context),
        'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND deleted_at IS NULL AND removed_at IS NULL ORDER BY created_at, id',
        [place.subAccountId, place.accountId, input.contactId],
      );
      return { cards: cards.map(cardOut) };
    },
  });

  return [link, page, confirm, list];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

export async function cardSaved(context: ToolContext, deps: Deps, account: AccountRow, place: Place, event: ProviderEvent): Promise<boolean> {
  const db = dbOf(context);
  const data = event.data;
  const setupId = str(data['setupId']);
  const token = str(data['token']);
  const brand = str(data['brand']);
  const last4 = str(data['last4']);
  const expMonth = int(data['expMonth']);
  const expYear = int(data['expYear']);
  if (setupId === null || token === null || brand === null || last4 === null || !/^\d{4}$/.test(last4) || expMonth === null || expYear === null) return false;
  const link = await one<CardLinkRow>(
    db,
    'SELECT * FROM payments.card_links WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_setup_id = $4 AND deleted_at IS NULL FOR UPDATE',
    [place.subAccountId, place.accountId, account.id, setupId],
  );
  if (!link) throw new ToolError({ code: 'invalid_input', message: 'No card link holds this card setup yet; send the event again.' });
  if (link.card_id !== null) return false;
  if (link.agreed_at === null) throw new ToolError({ code: 'invalid_input', message: 'No one has agreed on this card link yet, so the card is not saved; send the event again once they have.' });
  const id = uuidv7();
  await db.query(
    `INSERT INTO payments.cards (sub_account_id, account_id, id, contact_id, payment_account_id, provider_token, brand, last4, exp_month, exp_year, agreement_text, agreement_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, clock_timestamp())`,
    [place.subAccountId, place.accountId, id, link.contact_id, account.id, token, brand, last4, expMonth, expYear, link.agreement_text, link.agreed_at],
  );
  await logRow(context, 'saved-card', place, id, null);
  const before = await snap(db, 'card-link', place, link.id);
  const saved = await one<{ saved: boolean }>(db, 'SELECT payments.card_link_saved($1, $2) AS saved', [link.id, id]);
  if (saved?.saved !== true) throw new Error('the card link did not take the card the provider saved');
  await logRow(context, 'card-link', place, link.id, before);
  if (link.subscription_id !== null && link.subscription_change !== null) {
    await subscriptionCardSaved(context, deps, place, { subscriptionId: link.subscription_id, change: link.subscription_change, paymentAccountId: account.id }, id);
  }
  return true;
}
