// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mayDo, type Place, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { format } from './money.ts';
import { type InvoiceRow, invoiceStatus } from './store.ts';
import { seen } from './tools/sales.ts';

export const INVOICE_TIMELINE = 'payments-invoice';

export async function invoiceTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  if (!subject.types.includes('payment')) return [];
  if (!(await mayDo(context, place, 'payments', 'view'))) return [];
  const id = subject.record.id;
  const { rows } = await (context.db as ClientBase).query<InvoiceRow & { created_at: Date }>(
    `SELECT * FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND kind <> 'payment-link'
       AND (contact_id = $3 OR company_id = $3 OR opportunity_id = $3)
     ORDER BY created_at DESC, id DESC LIMIT 200`,
    [place.subAccountId, place.accountId, id],
  );
  const visible = await seen(context, place, rows.map((r) => r.contact_id));
  return rows
    .filter((r) => visible.has(r.contact_id))
    .map((r) => {
      const status = invoiceStatus(r, context);
      return {
        id: `invoice:${r.id}`,
        type: 'payment',
        at: new Date(r.created_at).toISOString(),
        refId: r.id,
        field: null,
        summary: `Invoice ${r.number}: ${status}, ${format(Number(r.total_micros), r.currency)}`,
      };
    });
}
