// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ACME_USER, usd } from '../_support/money.ts';
import { ACCOUNT_TOOLS, P, oneTime, paymentAccount, product, readInvoice, tokenOf, visitor, withPaymentsRights } from '../_support/payments.ts';
import { ada, bob, call, done, forbidden, lastEntry, loggedBy, mentions, refused, rest, undoLast, ident } from '../_support/steps.ts';

function inDays(n: number): string {
  return new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
}

function onClock(h: Harness, n: number): string {
  return new Date(h.clock.now() + n * 86_400_000).toISOString().slice(0, 10);
}

const DRAFT_CHANGE = 'payments.estimates.update';

async function estimate(h: Harness, expect: Expect, contactIds: string[], convertToInvoice = false, expiresOn = inDays(14)) {
  await paymentAccount(h, expect);
  const p = await product(h, expect);
  return done(
    expect,
    rest(h, ACME_USER),
    P.EstimateCreate,
    {
      contactIds,
      lines: [{ priceId: oneTime(p).id, quantity: 1 }, { description: 'Setup', unitAmount: usd(100), quantity: 1 }, { description: 'Training', unitAmount: usd(50), quantity: 1, optional: true }],
      expiresOn,
      convertToInvoice,
    },
    `an estimate with two lines and one optional line, expiring on ${expiresOn}`,
  );
}

async function sent(h: Harness, expect: Expect, contactIds: string[], convertToInvoice = false, expiresOn?: string) {
  const e = await estimate(h, expect, contactIds, convertToInvoice, expiresOn);
  return (await done(expect, rest(h, ACME_USER), P.EstimateSend, { id: e.id, channels: ['email'] }, 'sending the estimate')).estimate;
}

function pageOf(e: { recipients: { contactId: string; url: string | null }[] }, contactId: string): string {
  const url = e.recipients.find((r) => r.contactId === contactId)?.url;
  if (!url) throw new Error('the recipient has no page');
  return tokenOf(url);
}

const SEND = [...ACCOUNT_TOOLS, 'contacts.create', 'payments.products.create', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'payments.estimate.send.ac1': SEND,
  'payments.estimate.send.ac2': [...SEND, 'payments.invoices.pdf'],
  'payments.estimate.send.ac4': ['contacts.create'],
  'payments.estimate.send.ac5': SEND,
  'payments.estimate.send.ac6': SEND,
  'payments.estimate.send.ac3': SEND,
  'payments.estimate.send.ac7': [...ACCOUNT_TOOLS, 'contacts.create', 'payments.products.create', 'activity-log.undo'],
};

export default {
  'payments.estimate.send.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const before = h.fakes.email.sent.length;
    const e = await sent(h, expect, [a.id]);
    expect.equal(e.status, 'sent', 'the estimate is sent');
    const mail = h.fakes.email.sent.slice(before).find((m) => m.to.includes(ident(h, 'ada@example.com')));
    expect.ok(mail && `${mail.text ?? ''}${mail.html ?? ''}`.includes(pageOf(e, a.id)), 'the captured email has the estimate link');
    await loggedBy(h, expect, e.id, ACME_USER, 'the send');
  },
  'payments.estimate.send.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const e = await sent(h, expect, [a.id], true);
    const optional = e.lines.find((l) => l.optional);
    if (!optional) throw new Error('no optional line');
    const answered = await done(expect, visitor(h), P.EstimateRespond, { token: pageOf(e, a.id), decision: 'accept', optionalLineIds: [optional.id] }, 'Ada ticks the optional line and accepts');
    expect.equal(answered.status, 'accepted', 'the estimate is accepted');
    if (!answered.invoiceId) throw new Error('no invoice was made');
    const invoice = await readInvoice(h, expect, answered.invoiceId);
    expect.equal([invoice.contactId, invoice.lines.length], [a.id, 3], 'an invoice with all three lines exists for Ada');
  },
  'payments.estimate.send.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, P.EstimateCreate, { contactIds: [a.id], lines: [{ description: 'Setup', unitAmount: usd(100), quantity: 1 }], expiresOn: inDays(14) }), `over ${d.surface}`);
      }
    });
  },
  'payments.estimate.send.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const e = await sent(h, expect, [a.id, b.id]);
    await done(expect, visitor(h), P.EstimateRespond, { token: pageOf(e, a.id), decision: 'accept' }, 'Ada accepts');
    const message = refused(expect, await call(visitor(h), P.EstimateRespond, { token: pageOf(e, b.id), decision: 'decline', reason: 'no' }), 'invalid_input', 'Bob declines', 'token');
    mentions(expect, message, ['accepted'], 'the page says it was already accepted');
  },
  'payments.estimate.send.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const e = await sent(h, expect, [a.id]);
    const answered = await done(expect, visitor(h), P.EstimateRespond, { token: pageOf(e, a.id), decision: 'decline', reason: 'too expensive' }, 'Ada declines');
    expect.equal([answered.status, answered.declineReason], ['declined', 'too expensive'], 'the estimate is declined with the reason staff see');
  },
  'payments.estimate.send.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const e = await sent(h, expect, [a.id], false, onClock(h, 1));
    await h.clock.advance(2 * 86_400_000);
    const message = refused(
      expect,
      await call(visitor(h), P.EstimateRespond, { token: pageOf(e, a.id), decision: 'accept' }),
      'invalid_input',
      `Ada accepts the estimate that expired on ${e.expiresOn}, with the harness clock at ${new Date(h.clock.now()).toISOString().slice(0, 10)}`,
      'token',
    );
    mentions(expect, message, ['expired'], 'the page says the estimate has expired');
  },
  'payments.estimate.send.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const e = await estimate(h, expect, [a.id]);
    const gone = e.lines[1];
    if (!gone) throw new Error('the draft has no second line');
    const keep = e.lines.filter((l) => l.id !== gone.id).map((l) => ({ id: l.id, ...(l.priceId ? { priceId: l.priceId } : { description: l.description, unitAmount: l.unitAmount }), quantity: l.quantity, optional: l.optional }));
    const user = rest(h, ACME_USER);
    const removed = await user.call(DRAFT_CHANGE, { id: e.id, lines: keep });
    expect.ok(
      removed.ok,
      `removing the line '${gone.description}' from the draft estimate: no tool changes a draft estimate (${DRAFT_CHANGE} is not in acceptance/contracts/index.json, and packages/modules/payments/src/tools/estimates.ts has only create, send and respond): ${JSON.stringify(removed.ok ? null : removed.error)}`,
    );
    expect.equal(((removed.ok ? removed.data : {}) as { lines?: unknown[] }).lines?.length, 2, 'the draft has two lines left');
    expect.equal((await lastEntry(h, e.id)).action, DRAFT_CHANGE, 'the removal is the newest Activity log entry about the estimate');
    await undoLast(h, expect, user, e.id, 'undoing the removal a minute later');
    const listed = expect.done<{ estimates: { id: string; lines: { id: string; total: { amountMicros: number } }[]; total: { amountMicros: number } }[] }>(
      await user.call('payments.estimates.list', { contactId: a.id, limit: 200 }),
      "reading Ada's estimates",
    );
    const after = listed.estimates.find((x) => x.id === e.id);
    if (!after) throw new Error('the draft estimate is not listed');
    expect.equal(after.lines.map((l) => l.id).sort(), e.lines.map((l) => l.id).sort(), 'the line is back');
    expect.equal(after.lines.find((l) => l.id === gone.id)?.total, gone.total, 'with its totals');
    expect.equal(after.total, e.total, "and the estimate's total is as before");
  },
} satisfies Bindings;
