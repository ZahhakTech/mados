// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as Pay from '../_support/payments.ts';
import { W, done, enrolled, rest, trigger } from '../_support/workflows.ts';
import { listening } from '../workflows/helpers-triggers.ts';

const checks: AttackChecks = {
  async 'one declined renewal enrols once'({ h, expect }) {
    const enrolments = async (workflowId: string): Promise<number> =>
      (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM workflow_enrollments WHERE workflow_id = $1 AND deleted_at IS NULL AND NOT test', [workflowId])).rows[0]?.n ?? -1;
    const acme = await listening(h, expect, 'Payment problem', trigger(W.TRIGGERS.subscriptionFailed, {}), undefined);
    const birch = await listening(h, expect, 'Birch payment problem', trigger(W.TRIGGERS.subscriptionFailed, {}), undefined, { who: 'Lee', subAccount: 'Birch' });
    const { subscription: sub, contactId } = await Pay.subscription(h, expect, 'Bob');
    const bank = Pay.bankOf(h, contactId);
    try {
      const mark = await h.engine?.relay.mark();
      bank.decline(1);
      await Pay.passPeriodEnd(h, expect, sub.id);
      await enrolled(h, expect, acme.id, contactId, 'Bob enrolled once his renewal fails');
      if (mark !== undefined) {
        await h.engine?.relay.rewind(mark);
        await h.engine?.settle();
      }
      expect.equal({ acme: await enrolments(acme.id), birch: await enrolments(birch.id) }, { acme: 1, birch: 0 }, 'Enrollments after one declined renewal and the replay');
    } finally {
      bank.restore();
      await done(expect, rest(h, Pay.OWNER), Pay.P.SubscriptionCancel, { id: sub.id, at: 'now' }, "ending Bob's subscription").catch(() => undefined);
    }
  },
};

export default checks;
