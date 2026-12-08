// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import { type Deps, dbOf } from './common.ts';
import { receipt, refund } from './ledger.ts';
import { format } from './money.ts';
import type { PaymentRow } from './store.ts';

export interface ModuleCharge {
  name: string;
  amountMicros: number;
  currency: string;
  reference: { kind: string; id: string };
}

const REPORTS: Readonly<Record<string, { tool: string; found: string; idField: string; takesOrder: boolean; record: boolean; takes?: string; foundTakes?: string }>> = {
  'calendars.booking': {
    tool: 'calendars.bookings.payment.report',
    found: 'calendars.bookings.payment.found',
    idField: 'bookingId',
    takesOrder: false,
    record: true,
    takes: 'calendars.bookings.payment.takes',
    foundTakes: 'calendars.bookings.payment.found-takes',
  },
  'sites.submission': { tool: 'sites.submissions.payment.report', found: 'sites.submissions.payment.found', idField: 'submissionId', takesOrder: true, record: false },
};

export const REPORT_TOOLS: readonly string[] = Object.values(REPORTS).flatMap((r) => [r.tool, ...(r.takes === undefined ? [] : [r.takes])]);

export interface Reported {
  items: readonly { charge?: ModuleCharge | undefined }[];
  reference: { kind: string; id: string } | null;
}

export async function reportTakes(context: ToolContext, checkouts: readonly Reported[]): Promise<{ records: string[]; changes: string[] }> {
  const records = new Set<string>();
  const changes = new Set<string>();
  for (const checkout of checkouts) {
    const refs = [...checkout.items.flatMap((i) => (i.charge === undefined ? [] : [i.charge.reference])), ...(checkout.reference === null ? [] : [checkout.reference])];
    for (const ref of refs) {
      const to = REPORTS[ref.kind];
      if (!to?.record) continue;
      const tool = context.tenant.principal.kind === 'system' ? to.foundTakes : to.takes;
      const named = tool === undefined ? null : await context.tools.call(tool, { [to.idField]: ref.id });
      if (named?.ok) {
        const answer = named.data as { bookingIds?: string[]; contactIds?: string[] };
        for (const id of answer.bookingIds ?? []) changes.add(id);
        for (const id of answer.contactIds ?? []) records.add(id);
      } else changes.add(ref.id);
    }
  }
  return { records: [...records].sort(), changes: [...changes].sort() };
}

export interface PaidCheckout {
  id: string;
  items: readonly { quantity: number; charge?: ModuleCharge | undefined }[];
  reference?: { kind: string; id: string } | null | undefined;
  orderId?: string | null | undefined;
}

interface Owed {
  reference: { kind: string; id: string };
  name: string;
  amount: { amountMicros: number; currency: string };
}

export async function reportPaid(context: ToolContext, deps: Deps, place: Place, checkout: PaidCheckout, payment: PaymentRow | null, total: { amountMicros: number; currency: string } | null = null): Promise<void> {
  const whole = payment ? { amountMicros: Number(payment.amount_micros) - Number(payment.fee_micros ?? 0), currency: payment.currency } : (total ?? { amountMicros: 0, currency: 'USD' });
  const charged = checkout.items.filter((i) => i.charge !== undefined);
  const single = charged.length === 1;
  const owed: Owed[] = [];
  for (const item of charged) {
    const c = item.charge as ModuleCharge;
    owed.push({ reference: c.reference, name: c.name, amount: single ? whole : { amountMicros: c.amountMicros * item.quantity, currency: c.currency } });
  }
  const ref = checkout.reference ?? null;
  if (ref !== null && !owed.some((o) => o.reference.kind === ref.kind && o.reference.id === ref.id)) owed.push({ reference: ref, name: 'this purchase', amount: whole });
  for (const o of owed) {
    const to = REPORTS[o.reference.kind];
    if (!to) continue;
    const { amount } = o;
    const tool = context.tenant.principal.kind === 'system' ? to.found : to.tool;
    const tell = (status: 'paid' | 'refunded') =>
      context.tools.call(tool, {
        [to.idField]: o.reference.id,
        checkoutId: checkout.id,
        ...(payment ? { paymentId: payment.id } : {}),
        ...(checkout.orderId && to.takesOrder ? { orderId: checkout.orderId } : {}),
        status,
        amount,
      });
    const told = await tell('paid');
    if (!told.ok) {
      if (told.error.code === 'unknown_tool') continue;
      throw new ToolError(told.error);
    }
    const reason = (told.data as { refund?: { reason?: string } | null }).refund?.reason;
    if (reason === undefined || payment === null || amount.amountMicros === 0) continue;
    let refundId: string;
    try {
      ({ refundId } = await refund(context, deps, place, payment, amount.amountMicros, reason));
    } catch (error) {
      if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
      const shown = format(amount.amountMicros, amount.currency);
      context.activity.event({
        type: 'payments.refund-failed',
        schemaVersion: 1,
        recordKind: 'payment',
        recordId: payment.id,
        data: {
          paymentId: payment.id,
          reference: o.reference,
          attention: {
            key: `refund-failed:${payment.id}`,
            kind: 'refund-failed',
            title: `A refund of ${shown} for ${o.name} could not be made`,
            detail: `${reason} The payment must be refunded, and the provider refused the refund: ${error.message} Retry the refund.`,
            about: { kind: 'payment', id: payment.id },
            fix: { label: 'Retry the refund', tool: 'payments.refunds.create', input: { paymentId: payment.id }, url: null },
            deadline: null,
            right: { module: 'payments', action: 'refund' },
          },
        },
      });
      continue;
    }
    const after = await tell('refunded');
    if (!after.ok && after.error.code !== 'unknown_tool') throw new ToolError(after.error);
    await receipt(context, dbOf(context), place, { kind: 'refund', id: refundId }, payment.contact_id, o.name, amount.amountMicros, amount.currency, { why: reason });
  }
}
