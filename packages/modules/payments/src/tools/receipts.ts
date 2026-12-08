// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EventJobInput, kept, type AnyTool, type ToolContext } from '@mados/tools';
import { type Deps, dbOf, one, payTool, placeOf, retakeUnder, sendToContact } from '../common.ts';
import { receiptReviewLine } from '../product-reviews.ts';
import { RECEIPT_DUE, RECEIPT_KINDS, receiptFor, type ReceiptAbout } from '../ledger.ts';
import { EXAMPLE_ID, z } from '../schemas.ts';

async function receiptToSend(context: ToolContext, about: ReceiptAbout) {
  const db = dbOf(context);
  const place = placeOf(context);
  const kind = about.kind === 'order' ? 'order' : 'payment';
  let id = about.id;
  if (about.kind === 'refund') {
    const refund = await one<{ payment_id: string }>(
      db,
      'SELECT payment_id FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
      [place.subAccountId, place.accountId, about.id],
    );
    if (!refund) return 'No refund was made.';
    id = refund.payment_id;
  }
  const table = kind === 'order' ? 'orders' : 'payments';
  await retakeUnder(
    context,
    place,
    kind,
    id,
    () => db.query(`SELECT id FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR SHARE`, [place.subAccountId, place.accountId, id]),
    () => Promise.resolve({ also: [], changes: [] }),
  );
  return receiptFor(db, place, about);
}

export function receiptTools(deps: Deps): AnyTool[] {
  const send = payTool({
    name: 'payments.receipts.send',
    title: 'Send a receipt',
    description:
      "The platform's own job: sends the receipt a payer's call on a hosted page or the provider's event was owed for a payment, order or refund to its Contact by email, as the Sub-account, through conversations.send and its checks.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), reason: z.string().nullable() }),
    tables: ['messages', 'message_dispatches', 'payments.order_review_links'],
    actionClass: 'irreversible',
    action: 'view',
    principals: ['system'],
    onEvents: [RECEIPT_DUE],
    platformCalls: ['conversations.send'],
    examples: [{ eventId: EXAMPLE_ID, type: RECEIPT_DUE, recordKind: 'payment', recordId: EXAMPLE_ID }],
    async handler(input, context) {
      const kind = RECEIPT_KINDS.find((k) => k === input.recordKind);
      if (kind === undefined || input.recordId === null) return kept(context, { sent: false, reason: 'The event names no receipt.' });
      const owed = await receiptToSend(context, { kind, id: input.recordId });
      if (typeof owed === 'string') return kept(context, { sent: false, reason: owed });
      const review = kind === 'order' ? await receiptReviewLine(deps, context, placeOf(context), input.recordId) : null;
      const body = review === null ? owed.body : `${owed.body}\n\n${review}`;
      const result = await sendToContact(context, { contactId: owed.contactId, channel: 'email', to: null, subject: owed.subject, body, key: 'receipt' });
      return result.stored || context.activity.recorded ? { sent: result.sent, reason: result.reason } : kept(context, { sent: false, reason: result.reason });
    },
  });
  return [send];
}
