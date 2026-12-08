// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { declineNext } from '../_support/money.ts';
import { draft, payAsVisitor, readInvoice, savedCard, send } from '../_support/payments.ts';
import { passTo, poll } from '../_support/steps.ts';
import { ADA, pay, settled, usdm } from '../calendars/helpers-booking.ts';
import { rent, vanHire } from '../calendars/rentals.spec.ts';

const checks: AttackChecks = {
  async 'the rest invoice settles once'({ h, expect }) {
    const restInvoiceOf = async (bookingId: string): Promise<string | null> =>
      (await h.pools.admin.query<{ id: string | null }>("SELECT payment->>'restInvoiceId' AS id FROM bookings WHERE id = $1", [bookingId])).rows[0]?.id ?? null;
    const { cal, paymentAccountId } = await vanHire(h, expect, { amount: usdm(50), restHoursBefore: 48 });
    const pickup = new Date(h.clock.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const made = await rent(h, expect, cal.id, ADA(h), [pickup, '10:00'], [pickup, '14:00'], { pay: 'deposit' });
    await pay(h, expect, made, paymentAccountId);
    const booked = await settled(h, expect, made.id, (b) => b.status === 'booked', 'Ada pays the deposit and is booked');
    await savedCard(h, expect, booked.contactId);
    const due = booked.payment.due;
    expect.ok((due?.amountMicros ?? 0) > 0, 'the rest is due');
    declineNext(h);
    await passTo(h, Date.parse(booked.start) - 47 * 3_600_000);
    const restInvoice = await poll(async () => restInvoiceOf(made.id), 'the rest invoice sent to Ada', 20_000);

    const other = await draft(h, expect, booked.contactId, { lines: [{ description: 'Cleaning', unitAmount: due ?? usdm(1), quantity: 1 }] });
    const sentOther = (await send(h, expect, other.id)).invoice;
    await payAsVisitor(h, expect, sentOther);
    await h.engine?.settle();
    const afterOther = await settled(h, expect, made.id, () => true, 'reading the booking');
    expect.equal({ due: afterOther.payment.due, waiting: await restInvoiceOf(made.id) }, { due, waiting: restInvoice }, 'after Ada pays another invoice of hers');

    const mark = await h.engine?.relay.mark();
    await payAsVisitor(h, expect, await readInvoice(h, expect, restInvoice));
    const paid = await settled(h, expect, made.id, (b) => b.payment.due === null, 'the rest settled on the booking');
    expect.equal(paid.payment.paid?.amountMicros ?? 0, (booked.payment.paid?.amountMicros ?? 0) + (due?.amountMicros ?? 0), 'paid: the deposit and the rest');
    expect.ok((paid.payment.paid?.amountMicros ?? 0) > (booked.payment.paid?.amountMicros ?? 0), 'more than the deposit is paid');
    if (mark !== undefined) {
      await h.engine?.relay.rewind(mark);
      await h.engine?.settle();
    }
    const again = await settled(h, expect, made.id, () => true, 'reading the booking after the replay');
    expect.equal(
      { status: again.payment.status, paid: again.payment.paid, due: again.payment.due },
      { status: paid.payment.status, paid: paid.payment.paid, due: null },
      'the replayed paid event settles nothing more',
    );
  },
};

export default checks;
