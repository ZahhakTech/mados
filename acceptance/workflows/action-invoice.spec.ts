// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/money.ts';
import { paymentAccount, product, readInvoice } from '../_support/payments.ts';
import {
  ADMIN,
  C,
  CAST_TOOLS,
  RUN_TOOLS,
  ada,
  bob,
  done,
  enrol,
  enrollment,
  key,
  live,
  loggedByWorkflow,
  manual,
  mentions,
  outputOf,
  poll,
  refused,
  rest,
  rests,
  run,
  type Step,
} from '../_support/workflows.ts';
import * as CS from '../contracts/consent.ts';
import * as P from '../contracts/payments.ts';
import { undoWorkflowEntry } from './helpers-actions-b.ts';
import { lostRight } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const MONEY = ['payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive', 'payments.products.create', 'payments.invoices.pdf'] as const;
const BASE = [...RUN_TOOLS, ...CAST_TOOLS, ...MONEY] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.invoice.ac1': [...BASE],
  'workflows.action.invoice.ac2': [...BASE, 'needs-attention.list'],
  'workflows.action.invoice.ac3': [...RUN_TOOLS, ...CAST_TOOLS, 'payments.products.create', 'payments.invoices.record-payment', 'needs-attention.list'],
  'workflows.action.invoice.ac4': [...BASE, 'consent.withdraw'],
  'workflows.action.invoice.ac5': [...BASE, 'payments.estimates.create', 'payments.estimates.send'],
  'workflows.action.invoice.ac6': [...BASE, 'activity-log.undo'],
};

async function coaching(h: Harness, expect: Expect, document: 'invoice' | 'estimate' = 'invoice', subAccount = 'Acme'): Promise<Step> {
  const p = await product(h, expect, { name: 'Coaching', oneTime: usd(200), monthly: null, who: subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`, subAccount });
  return { id: key('invoice'), kind: 'invoice', document, items: [{ productId: p.id, name: 'Coaching', unitPrice: usd(200), quantity: 1 }], dueInDays: 7, channels: ['email'] };
}

function madeId(out: Record<string, unknown>): string {
  for (const k of ['invoiceId', 'estimateId', 'id']) if (typeof out[k] === 'string') return out[k];
  const nested = out['invoice'] ?? out['estimate'];
  if (nested && typeof nested === 'object' && typeof (nested as { id?: unknown }).id === 'string') return (nested as { id: string }).id;
  throw new Error(`the invoice step's output names no invoice: ${JSON.stringify(out)}`);
}

const mailTo = (h: Harness, mark: number, address: string | null) => h.fakes.email.sent.slice(mark).filter((m) => address !== null && m.to.includes(address));

export default {
  'workflows.action.invoice.ac1': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const step = await coaching(h, expect);
    const wf = await live(h, expect, 'Send invoice', manual([step]));
    const a = await ada(h, expect);
    const mark = h.fakes.email.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(e.status, 'finished', 'Ada passes the invoice step');
    const invoice = await readInvoice(h, expect, madeId(outputOf(expect, e, step.id, 'the invoice step')));
    expect.equal([invoice.contactId, invoice.total.amountMicros], [a.id, usd(200).amountMicros], "Ada has the 'Coaching' invoice for 200");
    const mail = mailTo(h, mark, a.email).at(-1);
    const token = invoice.payUrl.split('/').filter(Boolean).at(-1) ?? '';
    expect.ok(mail && `${mail.text ?? ''}${mail.html ?? ''}`.includes(token), 'the captured email holds its payment link');
    await loggedByWorkflow(h, expect, invoice.id, wf.id, 'Sam', 'the invoice');
  },

  'workflows.action.invoice.ac2': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const step = await coaching(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.email.sent.length;
    await lostRight(h, expect, { name: 'Send invoice', definition: manual([step]), recordId: a.id, module: 'payments', action: 'create', stepId: step.id }, async () => {
      expect.equal(mailTo(h, mark, a.email).length, 0, 'no invoice is created or sent');
    });
  },

  'workflows.action.invoice.ac3': async ({ h, expect }) => {
    const admin = 'Cedar Admin';
    const step = await coaching(h, expect, 'invoice', 'Cedar');
    const wf = await live(h, expect, 'Send invoice', manual([step]), { who: admin, subAccount: 'Cedar' });
    const a = await done(expect, rest(h, admin, 'Cedar'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') }, 'adding Ada in Cedar');
    const started = await enrol(h, expect, wf.id, a.id, { who: admin, subAccount: 'Cedar' });
    const e = await poll(async () => {
      const now = await enrollment(h, expect, started.id, admin, 'Cedar');
      return rests(now) ? now : null;
    }, 'the Enrollment to rest');
    expect.equal(e.status, 'finished', 'the Enrollment goes on past the invoice step');
    const { rows } = await h.pools.migrator.query<{ id: string }>(`SELECT id FROM payments.invoices WHERE contact_id = $1 AND kind = 'invoice' AND deleted_at IS NULL`, [a.id]);
    expect.equal(rows.length, 1, 'the invoice is still created for Ada, though Cedar has no Payment account');
    const invoice = rows[0];
    if (!invoice) throw new Error('no invoice for Ada');
    await done(expect, rest(h, admin, 'Cedar'), P.InvoiceRecordPayment, { id: invoice.id, amount: usd(200), method: 'cash' }, 'Ada pays it by hand, in cash');
  },

  'workflows.action.invoice.ac4': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const step = await coaching(h, expect);
    const wf = await live(h, expect, 'Send invoice', manual([step]));
    const a = await ada(h, expect);
    if (!a.email) throw new Error('Ada has no email');
    await done(expect, rest(h, ADMIN), CS.ConsentWithdraw, { contactId: a.id, destination: { email: a.email }, channel: 'email', purpose: 'marketing', method: 'unsubscribe-link' }, 'Ada unsubscribes from marketing email');
    const mark = h.fakes.email.sent.length;
    expect.equal((await run(h, expect, wf.id, a.id)).status, 'finished', 'Ada passes the invoice step');
    expect.equal(mailTo(h, mark, a.email).length, 1, 'the invoice email still goes, as an informational message');
  },

  'workflows.action.invoice.ac5': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const step = await coaching(h, expect, 'estimate');
    const wf = await live(h, expect, 'Send estimate', manual([step]));
    const b = await bob(h, expect);
    const mark = h.fakes.email.sent.length;
    expect.equal((await run(h, expect, wf.id, b.id)).status, 'finished', 'Bob passes the estimate step');
    expect.equal(mailTo(h, mark, b.email).length, 1, 'Bob gets the estimate by email');
  },

  'workflows.action.invoice.ac6': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const step = await coaching(h, expect);
    const wf = await live(h, expect, 'Send invoice', manual([step]));
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id);
    const invoiceId = madeId(outputOf(expect, e, step.id, 'the invoice step'));
    const undone = await undoWorkflowEntry(h, expect, [invoiceId], wf.id, 'undoing the sent invoice');
    const message = refused(expect, undone, 'invalid_input', 'undoing the sent invoice', 'entryId');
    mentions(expect, message, ['void'], 'the entry offers to void it instead');
    expect.equal((await readInvoice(h, expect, invoiceId)).status, 'sent', 'the invoice stays sent');
  },
} satisfies Bindings;
