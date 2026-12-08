// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, type AnyTool } from '@mados/tools';
import { type AccountRow, type Deps, SEND_MESSAGE, accountOf, canTakePayments, dbOf, invalid, lockUnder, logRow, notFound, one, payTool, placeOf, rows, salesAccount, snap, takeReferenced } from '../common.ts';
import { charge, receipt } from '../ledger.ts';
import { isWholeMinor } from '../money.ts';
import { EXAMPLE_ID, Id, MoneyInput, Payment, z } from '../schemas.ts';
import { type PaymentRow, dueOf, invoiceRow, paymentOut } from '../store.ts';
import { payInvoiceRow, visibleContactOrMissing } from './invoices.ts';

const TAP = 'Tap to pay';

const tapsOn = (deps: Deps, account: Pick<AccountRow, 'provider'>): boolean => deps.providers.get(account.provider)?.tapToPay === true;

const nameOf = (account: Pick<AccountRow, 'provider' | 'label'>): string => account.label ?? `The ${account.provider} Payment account`;

export function terminalTools(deps: Deps): AnyTool[] {
  const tap = payTool({
    name: 'payments.terminal.charge',
    title: 'Take a tap to pay payment',
    description:
      "Takes an in-person card payment tapped on a phone in the team app (readerToken: the token the provider's reader gives, never a card number): an invoice (what is due, or an amount when it allows part payment) on the Payment account it is paid on (a draft goes out as paid, on the Payment account new sales use), or an amount for a Contact on the Payment account new sales use. Refused, naming a Payment account here that would take it, when that account's provider does not take tap to pay. The payment links to its invoice and Contact, and the Contact gets a receipt. A tap for an invoice paid already changes nothing and answers the payment that paid it.",
    input: z.object({
      invoiceId: Id.optional(),
      contactId: Id.optional(),
      amount: MoneyInput.optional(),
      readerToken: z.string().min(1).max(500),
      description: z.string().trim().min(1).max(200).optional(),
    }),
    output: Payment,
    tables: ['payments.payments', 'payments.invoices'],
    actionClass: 'irreversible',
    undo: { none: 'A payment taken is refunded with payments.refunds.create; the receipt sent stays sent.' },
    action: 'edit',
    principals: ['user'],
    includes: [SEND_MESSAGE],
    examples: [{ invoiceId: EXAMPLE_ID, readerToken: 'tok_fake_tap' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.invoiceId === undefined && (input.amount === undefined || input.contactId === undefined)) {
        throw invalid('invoiceId', 'Name the invoice to pay, or the amount and the Contact paying it.');
      }
      const invoiceId = input.invoiceId;
      const invoice = invoiceId === undefined ? null : await lockUnder(context, place, 'invoice', invoiceId, () => invoiceRow(db, place, invoiceId, { lock: true }));
      if (invoiceId === undefined) await takeReferenced(context, place, [input.contactId]);
      if (input.invoiceId !== undefined && !invoice) throw notFound();
      if (invoice && invoice.state !== 'void' && invoice.state !== 'draft' && dueOf(invoice) === 0) {
        const last = await one<PaymentRow>(
          db,
          "SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND invoice_id = $3 AND status IN ('succeeded', 'processing') AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1",
          [place.subAccountId, place.accountId, invoice.id],
        );
        if (last) {
          await visibleContactOrMissing(context, place, invoice.contact_id, 'contact');
          return kept(context, paymentOut(last));
        }
      }
      const contactId = invoice?.contact_id ?? input.contactId ?? '';
      await visibleContactOrMissing(context, place, contactId, 'contact');
      const account = invoice?.payment_account_id ? await accountOf(db, context.tenant, invoice.payment_account_id) : invoice && invoice.state !== 'draft' ? null : await salesAccount(db, place);
      if (!account || !canTakePayments(account)) throw invalid('readerToken', 'No Payment account here can take this payment yet.');
      if (!tapsOn(deps, account)) {
        const ready = await rows<AccountRow>(db, "SELECT * FROM payments.accounts WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND status = 'ready' ORDER BY created_at, id", [
          place.subAccountId,
          place.accountId,
        ]);
        const would = ready.find((a) => tapsOn(deps, a) && canTakePayments(a));
        throw invalid(
          'readerToken',
          `${nameOf(account)} does not support tap to pay. ${
            would ? `${nameOf(would)} does: make it the Payment account for new sales${invoice ? ', or send the invoice on it' : ''}.` : 'Connect a Payment account whose provider supports tap to pay.'
          }`,
        );
      }
      if (invoice) {
        let row = invoice;
        if (row.state === 'draft') {
          const before = await snap(db, 'invoice', place, row.id);
          await db.query("UPDATE payments.invoices SET state = 'sent', payment_account_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [
            place.subAccountId,
            place.accountId,
            row.id,
            account.id,
          ]);
          await logRow(context, 'invoice', place, row.id, before);
          row = (await invoiceRow(db, place, row.id, { lock: true })) ?? row;
        }
        const payment = await payInvoiceRow(context, deps, place, row, { method: 'card', card: input.readerToken, amount: input.amount, path: 'readerToken' });
        return paymentOut(payment);
      }
      const amount = input.amount;
      if (!amount) throw invalid('amount', 'Name the amount to take.');
      if (amount.amountMicros <= 0 || !isWholeMinor(amount.amountMicros, amount.currency)) throw invalid('amount', 'Take a positive amount in whole minor units, such as cents.');
      const description = input.description ?? TAP;
      const payment = await charge(context, deps, {
        place,
        account,
        amountMicros: amount.amountMicros,
        currency: amount.currency,
        method: 'card',
        card: input.readerToken,
        contactId,
        customer: contactId,
        description,
        path: 'readerToken',
      });
      if (payment.status === 'succeeded') await receipt(context, db, place, { kind: 'payment', id: payment.id }, contactId, description, amount.amountMicros, amount.currency);
      return paymentOut(payment);
    },
  });
  return [tap];
}
