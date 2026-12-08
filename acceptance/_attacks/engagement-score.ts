// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { sent } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { texted } from '../_support/messaging.ts';
import { draft, payAsVisitor, send } from '../_support/payments.ts';
import { view } from '../_support/sites.ts';
import { addressOf } from '../sites/helpers.ts';
import { acmeWithForm, known } from '../sites/tracking-support.ts';

const OFFER = 'https://acme.example/offer';

const checks: AttackChecks = {
  async 'an email the Contact opens'({ h, expect, given }) {
    const record = await sent(h, expect, given?.['contactId'] ?? '', given?.['email'] ?? '');
    await fake(h, 'email').report(record.providerId, 'opened', {});
    return record.providerId;
  },

  async 'an email the Contact clicks'({ h, expect, given }) {
    const record = await sent(h, expect, given?.['contactId'] ?? '', given?.['email'] ?? '');
    await fake(h, 'email').report(record.providerId, 'clicked', { url: OFFER });
    return record.providerId;
  },

  async 'a form the Contact sends'({ h, expect, given }) {
    const { site, quote } = await acmeWithForm(h, expect);
    await known(h, expect, site, quote, given?.['email'] ?? '', false);
  },

  async 'a page the Contact views'({ h, expect, given }) {
    const { site, quote } = await acmeWithForm(h, expect);
    const visitor = await known(h, expect, site, quote, given?.['email'] ?? '', true);
    expect.done(await view(visitor.d, addressOf(site, '/pricing'), { visitorToken: visitor.token }), 'the Contact viewing /pricing');
  },

  async 'an invoice the Contact pays'({ h, expect, given }) {
    const invoice = await draft(h, expect, given?.['contactId'] ?? '');
    const out = await send(h, expect, invoice.id);
    await payAsVisitor(h, expect, out.invoice);
  },

  async 'a text the Contact sends'({ h, expect, given }) {
    await texted(h, expect, { id: given?.['contactId'] ?? '', phone: given?.['phone'] ?? null }, `Can I move my cleaning to Friday? (${Date.now().toString(36)})`);
  },
};

export default checks;
