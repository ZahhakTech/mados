// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, uuidv7, type AnyTool } from '@mados/tools';
import { dbOf, invalid, lockUnder, logRow, nextNumber, notFound, one, payTool, placeOf, rows, snap, STAFF, takeReferenced } from '../common.ts';
import { isWholeMinor } from '../money.ts';
import { totals } from '../pricing.ts';
import { Currency, Id, Instant, z } from '../schemas.ts';
import type { OrderLineStored, StoredLine } from '../store.ts';
import { insertInvoice, visibleContactOrMissing } from './invoices.ts';

const REMOVED_BY = ['imports.remove'] as const;

export function historyTools(): AnyTool[] {
  const add = payTool({
    name: 'payments.history.add',
    title: 'Import a past payment',
    description:
      "For an Import: a payment a Contact made before, as history. It adds an invoice paid on that date by a payment marked imported, shown in the Contact's invoices and payments; no provider is asked, no card is charged, no receipt is sent and nothing is charged to the Wallet. A row imported again (the same externalId) adds nothing, unless the import that brought it in was removed.",
    input: z.object({
      contactId: Id,
      amountMicros: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      currency: Currency,
      paidAt: Instant,
      description: z.string().trim().min(1).max(500).optional(),
      number: z.string().trim().min(1).max(40).optional(),
      externalId: z.string().trim().min(1).max(200),
    }),
    output: z.object({ invoiceId: Id, paymentId: Id }),
    tables: ['payments.invoices', 'payments.payments', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    principals: ['import'],
    history: true,
    examples: [{ contactId: '00000000-0000-7000-8000-000000000001', amountMicros: 25_000_000, currency: 'USD', paidAt: '2026-01-15T12:00:00Z', externalId: 'inv-1001' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId]);
      const done = await one<{ id: string; invoice_id: string | null }>(
        db,
        'SELECT id, invoice_id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND import_key = $3 AND deleted_at IS NULL FOR UPDATE',
        [place.subAccountId, place.accountId, input.externalId],
      );
      if (done?.invoice_id) return kept(context, { invoiceId: done.invoice_id, paymentId: done.id });
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      if (!isWholeMinor(input.amountMicros, input.currency)) throw invalid('amountMicros', 'Give the amount in whole minor units, such as cents.');
      const paidAt = new Date(input.paidAt);
      if (paidAt.getTime() > context.now()) throw invalid('paidAt', 'A past payment was paid before now.');
      const day = input.paidAt.slice(0, 10);
      const line: StoredLine = {
        id: uuidv7(),
        kind: 'item',
        productId: null,
        priceId: null,
        variantId: null,
        description: input.description ?? 'Imported payment',
        quantity: 1,
        unitMicros: input.amountMicros,
        discountMicros: null,
        taxRateBps: 0,
        taxMicros: 0,
        totalMicros: input.amountMicros,
        optional: false,
      };
      const invoice = await insertInvoice(context, place, { contactId: input.contactId, priced: totals([line], input.currency), issuedOn: day, dueOn: day, allowPartial: false, methods: [], account: null, kind: 'invoice' });
      const before = await snap(db, 'invoice', place, invoice.id, { lock: true });
      const taken = input.number === undefined ? null : await one(db, 'SELECT 1 FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND number = $3', [place.subAccountId, place.accountId, input.number]);
      await db.query(
        `UPDATE payments.invoices SET state = 'sent', paid_micros = total_micros, sent_at = $4, number = coalesce($5, number), version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, invoice.id, paidAt, input.number !== undefined && !taken ? input.number : null],
      );
      await logRow(context, 'invoice', place, invoice.id, before);
      const paymentId = uuidv7();
      await db.query(
        `INSERT INTO payments.payments (sub_account_id, account_id, id, amount_micros, currency, method, status, contact_id, invoice_id, imported, import_key, created_at)
         VALUES ($1, $2, $3, $4, $5, 'other', 'succeeded', $6, $7, true, $8, $9)`,
        [place.subAccountId, place.accountId, paymentId, input.amountMicros, input.currency, input.contactId, invoice.id, input.externalId, paidAt],
      );
      await logRow(context, 'payment', place, paymentId, null);
      return { invoiceId: invoice.id, paymentId };
    },
  });

  const addOrder = payTool({
    name: 'payments.orders.history.add',
    title: 'Import a past order',
    description:
      "For an Import: an order a Contact placed before, as history. It adds the order with its lines, marked imported with the import's source and paid on its date by a payment marked imported, shown in the Contact's orders and payments; no provider is asked, no card is charged, no receipt is sent, nothing is charged to the Wallet and no order trigger fires. A row imported again (the same externalId) adds nothing, unless the import that brought it in was removed.",
    input: z.object({
      contactId: Id,
      placedAt: Instant,
      currency: Currency,
      lines: z
        .array(z.object({ name: z.string().trim().min(1).max(500), quantity: z.number().int().min(1).max(1_000_000), unitAmountMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }))
        .min(1)
        .max(200),
      number: z.string().trim().min(1).max(40).optional(),
      source: z.string().trim().min(1).max(200),
      externalId: z.string().trim().min(1).max(200),
    }),
    output: z.object({ orderId: Id, paymentId: Id }),
    tables: ['payments.orders', 'payments.payments', 'payments.sequences'],
    actionClass: 'reversible',
    action: 'create',
    principals: ['import'],
    history: true,
    examples: [{ contactId: '00000000-0000-7000-8000-000000000001', placedAt: '2026-01-15T12:00:00Z', currency: 'USD', lines: [{ name: 'Starter kit', quantity: 1, unitAmountMicros: 49_000_000 }], source: 'OtherCRM', externalId: 'order-1001' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId]);
      const done = await one<{ id: string; order_id: string | null }>(
        db,
        'SELECT id, order_id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND import_key = $3 AND deleted_at IS NULL FOR UPDATE',
        [place.subAccountId, place.accountId, input.externalId],
      );
      if (done?.order_id) return kept(context, { orderId: done.order_id, paymentId: done.id });
      if (done) throw invalid('externalId', 'This row was imported already as something other than an order.');
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      input.lines.forEach((l, i) => {
        if (!isWholeMinor(l.unitAmountMicros, input.currency)) throw invalid(`lines.${i}.unitAmountMicros`, 'Give the amount in whole minor units, such as cents.');
      });
      const placedAt = new Date(input.placedAt);
      if (placedAt.getTime() > context.now()) throw invalid('placedAt', 'A past order was placed before now.');
      const lines: OrderLineStored[] = input.lines.map((l) => ({
        id: uuidv7(),
        productId: null,
        priceId: null,
        variantId: null,
        description: l.name,
        quantity: l.quantity,
        fulfilled: l.quantity,
        unitMicros: l.unitAmountMicros,
        totalMicros: l.unitAmountMicros * l.quantity,
      }));
      const total = lines.reduce((sum, l) => sum + l.totalMicros, 0);
      if (total <= 0) throw invalid('lines', 'A past order totals more than nothing.');
      if (!Number.isSafeInteger(total)) throw invalid('lines', 'This order totals more than we can keep.');
      const taken = input.number === undefined ? null : await one(db, 'SELECT 1 FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND number = $3', [place.subAccountId, place.accountId, input.number]);
      const number = input.number !== undefined && !taken ? input.number : await nextNumber(db, place, 'order');
      const orderId = uuidv7();
      await db.query(
        `INSERT INTO payments.orders (sub_account_id, account_id, id, number, contact_id, lines, currency, total_micros, imported, source, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10)`,
        [place.subAccountId, place.accountId, orderId, number, input.contactId, JSON.stringify(lines), input.currency, total, input.source, placedAt],
      );
      await logRow(context, 'order', place, orderId, null);
      const paymentId = uuidv7();
      await db.query(
        `INSERT INTO payments.payments (sub_account_id, account_id, id, amount_micros, currency, method, status, contact_id, order_id, imported, import_key, created_at)
         VALUES ($1, $2, $3, $4, $5, 'other', 'succeeded', $6, $7, true, $8, $9)`,
        [place.subAccountId, place.accountId, paymentId, total, input.currency, input.contactId, orderId, input.externalId, placedAt],
      );
      await logRow(context, 'payment', place, paymentId, null);
      return { orderId, paymentId };
    },
  });

  const remove = payTool({
    name: 'payments.history.remove',
    title: 'Remove imported payments',
    description: 'For removing an Import: puts the imported payments named, and the invoices or orders they paid, in the trash. Refunds nothing and sends nothing; a payment that was not imported is not found.',
    input: z.object({ ids: z.array(Id).min(1).max(500) }),
    output: z.object({ removed: z.array(Id) }),
    tables: ['payments.invoices', 'payments.orders', 'payments.payments'],
    actionClass: 'reversible',
    action: 'delete',
    nestedIn: REMOVED_BY,
    principals: STAFF,
    examples: [{ ids: ['00000000-0000-7000-8000-000000000001'] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const ids = [...new Set(input.ids)];
      const found = await lockUnder(context, place, 'payment', ids, () =>
        rows<{ id: string; invoice_id: string | null; order_id: string | null }>(
          db,
          'SELECT id, invoice_id, order_id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND imported AND deleted_at IS NULL ORDER BY id FOR UPDATE',
          [place.subAccountId, place.accountId, ids],
        ),
      );
      if (found.length !== ids.length) throw notFound();
      for (const p of found) {
        const was = await snap(db, 'payment', place, p.id, { lock: true });
        await db.query('UPDATE payments.payments SET deleted_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, p.id]);
        await logRow(context, 'payment', place, p.id, was);
        if (p.invoice_id) {
          const inv = await snap(db, 'invoice', place, p.invoice_id, { lock: true });
          if (inv && inv.value['deleted_at'] == null) {
            await db.query('UPDATE payments.invoices SET deleted_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, p.invoice_id]);
            await logRow(context, 'invoice', place, p.invoice_id, inv);
          }
        }
        if (p.order_id) {
          const order = await snap(db, 'order', place, p.order_id, { lock: true });
          if (order && order.value['deleted_at'] == null && order.value['imported'] === true) {
            await db.query('UPDATE payments.orders SET deleted_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, p.order_id]);
            await logRow(context, 'order', place, p.order_id, order);
          }
        }
      }
      return { removed: found.map((p) => p.id) };
    },
  });

  return [add, addOrder, remove];
}
