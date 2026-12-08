// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootLifecycle, emailsTo } from './attack-payments-lifecycle.ts';
import { checkout, complete, contact, deliver, ok, oneTime, paidInvoice, product, rest, usd } from './attack-payments.ts';

type Kind = 'order' | 'payment' | 'refund';
let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
  ok(await rest(h).call('payments.product-reviews.settings.update', { on: true }), 'turn on order review links');
}, 120_000);
afterAll(async () => { await h?.close(); });

async function receipt(kind: Kind) {
  if (kind === 'order') {
    const payer = await contact(h);
    const price = oneTime(await product(h, { oneTime: usd(49) }));
    const started = await checkout(h, [{ priceId: price.id, quantity: 1 }], { customer: { email: payer.email } });
    const { order } = ok<{ order: { id: string } }>(await complete(h, started.id), 'complete the fake checkout');
    return { id: order.id, payerId: payer.id, lockId: order.id, table: 'orders' as const };
  }
  const { payment, contactId } = await paidInvoice(h);
  if (kind === 'payment') return { id: payment.id, payerId: contactId, lockId: payment.id, table: 'payments' as const };
  if (!payment.paymentAccountId) throw new Error('the fake invoice has no payment account');
  const providerRefundId = 're_' + randomUUID();
  ok(await deliver(h, payment.paymentAccountId, { type: 'refund.succeeded', data: { paymentId: payment.providerPaymentId, refundId: providerRefundId, amountMicros: 7_000_000 } }), 'report the fake provider’s refund');
  const row = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.refunds WHERE payment_id = $1 AND provider_refund_id = $2', [payment.id, providerRefundId]);
  expect(row.rows).toHaveLength(1);
  return { id: row.rows[0]!.id, payerId: contactId, lockId: payment.id, table: 'payments' as const };
}

async function firstWaiter(blocker: number): Promise<number> {
  const wait = async () => {
    const { rows } = await h.pools.admin.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))', [blocker],
    );
    return rows[0]?.pid;
  };
  let found: number | undefined;
  await expect.poll(async () => { found = await wait(); return found; }, { timeout: 5_000 }).toBeDefined();
  return found!;
}

it.each(['order', 'payment', 'refund'] as const)('sends the %s receipt once to the kept Contact after a merge', async kind => {
  const engine = h.engine;
  if (!engine) throw new Error('the receipt job needs the engine');
  const keep = await contact(h);
  const stop = engine.relay.hold(event => event.kind === 'business' && event.type === 'payments.receipt.due' && event.recordKind === kind);
  const due = await (async () => {
    try {
      const made = await receipt(kind);
      await engine.settle();
      return made;
    } finally { stop(); }
  })();
  const payer = ok<{ email: string }>(await rest(h).call('contacts.get', { id: due.payerId }), 'read the original payer');
  const emailsBefore = h.fakes.email.sent.length;
  const sql = h.pools.admin;
  const gate = await sql.connect();
  const sub = h.world.subAccount('Acme');
  const eventId = randomUUID();
  const refundJob = async () => {
    const result = await h.runtime.run('payments.receipts.send', { eventId, type: 'payments.receipt.due', recordKind: 'refund', recordId: due.id }, {
      surface: 'workflow', operationId: 'payments.receipts.send:' + eventId,
      tenant: { accountId: sub.accountId, subAccountId: sub.id, principal: { kind: 'system', id: 'events' }, permissionVersion: 1 },
    });
    if (!result.ok) throw new Error('handle the refund receipt: ' + result.error.message);
    return (result.data as { sent: boolean }).sent;
  };
  let merging: Promise<unknown> | undefined;
  let sending: Promise<unknown> | undefined;
  try {
    await gate.query('BEGIN');
    const { rows } = await gate.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid FROM payments.${due.table} WHERE id = $1 FOR UPDATE`, [due.lockId]);
    expect(rows).toHaveLength(1);
    merging = rest(h).call('contacts.merge.apply', { keepId: keep.id, mergeId: due.payerId }).then(result => ok(result, 'merge the payer'));
    const mergePid = await firstWaiter(rows[0]!.pid);
    sending = kind === 'refund' ? refundJob() : engine.relay.release(events => [...events, ...events]);
    await firstWaiter(mergePid);
    expect(emailsTo(h, keep.email, emailsBefore)).toEqual([]);
    expect(emailsTo(h, payer.email, emailsBefore)).toEqual([]);
    if (kind === 'order') {
      expect((await sql.query('SELECT id FROM payments.order_review_links WHERE order_id = $1', [due.id])).rowCount).toBe(0);
    }
  } finally {
    try { await gate.query('ROLLBACK'); } finally { gate.release(); }
    await Promise.all([merging, sending]);
  }
  if (kind === 'refund') expect(await refundJob()).toBe(true);
  await engine.settle();
  expect(emailsTo(h, payer.email, emailsBefore)).toEqual([]);
  const actual = emailsTo(h, keep.email, emailsBefore);
  expect(actual).toHaveLength(1);
  const message = actual[0]!;
  expect(message.subject).toMatch(kind === 'refund' ? /refund/i : /receipt/i);
  const { rows } = await sql.query<{ contact: string; thread: string }>(
    'SELECT m.contact_id AS contact, c.contact_id AS thread FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.subject = $1 AND $2 = ANY(m.to_addresses) AND m.deleted_at IS NULL',
    [message.subject, keep.email],
  );
  expect(rows).toEqual([{ contact: keep.id, thread: keep.id }]);
  if (kind === 'order') {
    const links = await sql.query<{ contact_id: string; token: string }>('SELECT contact_id, token FROM payments.order_review_links WHERE order_id = $1 AND deleted_at IS NULL', [due.id]);
    expect(links.rows).toHaveLength(1);
    expect(links.rows[0]!.contact_id).toBe(keep.id);
    expect(message.text).toContain(links.rows[0]!.token);
  }
}, 120_000);
