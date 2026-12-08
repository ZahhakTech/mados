// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { metaLeadAd } from '../marketing/ads-support.ts';
import { usd } from '../_support/money.ts';
import { ACME_ADMIN, P, oneTime, paymentAccount, product, visitor } from '../_support/payments.ts';

const said = (o: Outcome) => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);

const checks: AttackChecks = {
  async 'a checkout paid by a buyer who types their name'({ h, expect, given }) {
    const address = given?.['email'] ?? '';
    const by = given?.['by'] === 'staff' ? h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest') : visitor(h);
    await paymentAccount(h, expect);
    const sold = await product(h, expect, { name: `Whitening kit ${randomUUID().slice(0, 6)}`, oneTime: usd(30), monthly: null });
    const started = expect.done<{ id: string }>(await by.call('payments.checkouts.create', { items: [{ priceId: oneTime(sold).id, quantity: 1 }] }), 'the buyer opening a checkout');
    const paid = await by.call('payments.checkouts.complete', { id: started.id, card: P.FAKE_CARD, customer: { email: address, firstName: 'Rosa', lastName: 'Delgado' } });
    const { rows } = await h.pools.admin.query<{ c: string | null; customer: Record<string, unknown> | null }>(
      `SELECT coalesce(k.contact_id, o.contact_id)::text AS c, k.customer FROM payments.checkouts k
         LEFT JOIN payments.orders o ON o.sub_account_id = k.sub_account_id AND o.account_id = k.account_id AND o.id = k.order_id
        WHERE k.id = $1`,
      [started.id],
    );
    const typed = rows[0]?.customer ?? null;
    return { contactId: rows[0]?.c ?? null, paid: said(paid), typed: typed === null ? null : { firstName: typed['firstName'] ?? null, lastName: typed['lastName'] ?? null } };
  },

  async 'an ad lead form answered with a name, once for each email'({ h, expect, given }) {
    const emails = JSON.parse(given?.['emails'] ?? '[]') as string[];
    const lead = await metaLeadAd(h, expect);
    for (const address of emails) await lead.answer({ full_name: 'Rosa Delgado', email: address });
  },
};

export default checks;
