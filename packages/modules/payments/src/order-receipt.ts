// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { one } from './common.ts';
import { format } from './money.ts';
import type { OrderLineStored } from './store.ts';

export interface OrderForReceipt {
  number: string;
  contact_id: string | null;
  lines: readonly OrderLineStored[];
  currency: string;
  shipping_micros: string | null;
  pickup: boolean;
  discount_micros: string;
  tax_micros: string;
  total_micros: string;
  coupon_code: string | null;
}

type Words = { subject: string; body: string };

const percent = (bps: number): string => `${bps / 100}%`;

export function orderReceiptWords(order: OrderForReceipt, feeMicros = 0): Words {
  const c = order.currency;
  const money = (micros: number) => format(micros, c);
  const total = Number(order.total_micros);
  const discount = Number(order.discount_micros);
  const tax = Number(order.tax_micros);
  const shipping = order.shipping_micros === null ? null : Number(order.shipping_micros);
  const subtotal = order.lines.reduce((sum, l) => sum + l.totalMicros, 0);
  const rows = order.lines.map((l) => `${l.quantity === 1 ? '' : `${l.quantity} × `}${l.description}: ${money(l.totalMicros)}`);
  if (discount > 0 || shipping !== null || tax > 0) rows.push(`Subtotal: ${money(subtotal)}`);
  if (discount > 0) rows.push(`Discount${order.coupon_code === null ? '' : ` (${order.coupon_code})`}: -${money(discount)}`);
  if (order.pickup) rows.push('Pickup: no shipping');
  else if (shipping !== null) rows.push(`Shipping: ${shipping === 0 ? 'free' : money(shipping)}`);
  if (tax > 0) {
    const included = total === subtotal - discount + (shipping ?? 0);
    const byRate = new Map<string, number>();
    for (const l of order.lines) {
      if (!l.tax || l.tax.amountMicros === 0) continue;
      const label = `${l.tax.label}, ${percent(l.tax.rateBps)}`;
      byRate.set(label, (byRate.get(label) ?? 0) + l.tax.amountMicros);
    }
    const itemised = [...byRate.values()].reduce((a, b) => a + b, 0) === tax;
    const say = included ? 'Includes tax' : 'Tax';
    if (itemised) for (const [label, amount] of byRate) rows.push(`${say} (${label}): ${money(amount)}`);
    else rows.push(`${say}: ${money(tax)}`);
  }
  rows.push(`Total: ${money(total)}`);
  if (feeMicros > 0) {
    rows.push(`Processing fee: ${money(feeMicros)}`);
    rows.push(`Paid: ${money(total + feeMicros)}`);
  }
  return { subject: `Your receipt: order ${order.number}`, body: `Thank you. We received ${money(total + feeMicros)} for order ${order.number}.\n\n${rows.join('\n')}` };
}

export async function orderReceipt(
  db: ClientBase,
  place: Place,
  orderId: string,
  plain: (totalMicros: number, currency: string) => Words,
): Promise<({ contactId: string } & Words) | string> {
  const order = await one<OrderForReceipt>(
    db,
    `SELECT number, contact_id, lines, currency, shipping_micros, pickup, discount_micros, tax_micros, total_micros, coupon_code FROM payments.orders
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, orderId],
  );
  if (!order) return 'The order is gone.';
  if (order.contact_id === null) return 'The order names no Contact.';
  const fee = await one<{ fee: string }>(
    db,
    "SELECT coalesce(sum(fee_micros), 0)::text AS fee FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND order_id = $3 AND status = 'succeeded' AND deleted_at IS NULL",
    [place.subAccountId, place.accountId, orderId],
  );
  let words: Words;
  try {
    words = orderReceiptWords(order, Number(fee?.fee ?? 0));
  } catch {
    words = plain(Number(order.total_micros), order.currency);
  }
  return { contactId: order.contact_id, ...words };
}
