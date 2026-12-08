// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { escapeHtml } from '@mados/shared';
import type { Pool } from 'pg';
import { type Clock, day } from './common.ts';
import { format } from './money.ts';
import { type InvoiceRow, dueOf, invoiceStatus } from './store.ts';

const STATUS: Record<ReturnType<typeof invoiceStatus>, string> = {
  draft: 'Draft',
  sent: 'Due',
  processing: 'Payment on its way',
  'partly-paid': 'Partly paid',
  paid: 'Paid',
  refunded: 'Refunded',
  'partly-refunded': 'Partly refunded',
  overdue: 'Overdue',
  void: 'Void',
};

const notFound = () => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

function page(row: InvoiceRow, business: string, clock: Clock): string {
  const money = (micros: string | number) => escapeHtml(format(Number(micros), row.currency));
  const lines = row.lines
    .filter((l) => !l.optional || l.chosen === true)
    .map((l) => `<tr><td>${escapeHtml(l.description)}</td><td>${l.quantity}</td><td>${money(l.totalMicros)}</td></tr>`)
    .join('');
  const status = invoiceStatus(row, clock);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Invoice ${escapeHtml(row.number)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}td,th{padding:.4rem 0;text-align:start}td:last-child,th:last-child{text-align:end}</style></head>
<body><h1>Invoice ${escapeHtml(row.number)}</h1><p>${escapeHtml(business)}</p><p>${STATUS[status]}${status === 'void' || status === 'paid' ? '' : ` by ${escapeHtml(day(row.due_on))}`}</p>
<table><thead><tr><th>Item</th><th>Quantity</th><th>Amount</th></tr></thead><tbody>${lines}</tbody></table>
<p>Total: ${money(row.total_micros)}</p><p>Amount due: ${money(status === 'void' ? 0 : dueOf(row))}</p></body></html>`;
}

export function invoicePages(migrator: Pool): { fetch(request: Request): Promise<Response> } {
  return {
    async fetch(request) {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const match = /^\/invoices\/([A-Za-z0-9_-]{16,128})$/.exec(new URL(request.url).pathname);
      if (!match?.[1]) return notFound();
      const { rows } = await migrator.query<InvoiceRow & { business: string; now_ms: number }>(
        `SELECT i.*, s.name AS business, (extract(epoch FROM now()) * 1000)::float8 AS now_ms FROM payments.invoices i JOIN public.sub_accounts s ON s.id = i.sub_account_id AND s.account_id = i.account_id
          WHERE i.pay_token = $1 AND i.deleted_at IS NULL AND i.state <> 'draft'`,
        [match[1]],
      );
      const row = rows[0];
      if (!row) return notFound();
      const nowMs = Number(row.now_ms);
      return new Response(page(row, row.business, { now: () => nowMs }), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' },
      });
    },
  };
}
