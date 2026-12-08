// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { savedCard } from '../_support/payments.ts';
import { passTo } from '../_support/steps.ts';
import { ADA, pay, settled, usdm } from '../calendars/helpers-booking.ts';
import { rent, vanHire } from '../calendars/rentals.spec.ts';

const OWNER = 'Owner of Harbor';

const checks: AttackChecks = {
  async 'the rest waits while the booking is in the trash'({ h, expect }) {
    const { cal, paymentAccountId } = await vanHire(h, expect, { amount: usdm(50), restHoursBefore: 48 });
    const pickup = new Date(h.clock.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const made = await rent(h, expect, cal.id, ADA(h), [pickup, '10:00'], [pickup, '14:00'], { pay: 'deposit' });
    await pay(h, expect, made, paymentAccountId);
    const booked = await settled(h, expect, made.id, (b) => b.status === 'booked', 'Ada pays the deposit and is booked');
    await savedCard(h, expect, booked.contactId);
    expect.ok((booked.payment.due?.amountMicros ?? 0) > 0, 'the rest is due');
    const owner = h.as(OWNER, { subAccount: 'Acme' }).driver('rest');
    const charges = () => h.fakes.payments.sent.length;
    const before = charges();
    const trashed = await owner.call('contacts.delete', { id: booked.contactId });
    expect.ok(trashed.ok, 'Ada moved to the trash');
    await h.engine?.settle();
    await passTo(h, Date.parse(booked.start) - 47 * 3_600_000);
    await h.engine?.settle();
    const inTrash = charges() - before;
    const restored = await owner.call('contacts.restore', { id: booked.contactId });
    expect.ok(restored.ok, 'Ada restored');
    await h.engine?.settle();
    await h.clock.advance(60_000);
    await h.engine?.settle();
    await h.clock.advance(60_000);
    const after = charges() - before;
    expect.equal({ inTrash, atMostOnce: after <= 1 }, { inTrash: 0, atMostOnce: true }, `the rest charged ${inTrash} time(s) in the trash and ${after} in all`);
    return after;
  },
};

export default checks;
