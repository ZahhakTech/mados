// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/payments.ts';
import { S, USER, VIEW_ONLY, asKim, assistant, call, done, form, forbiddenEach, lastEntry, mentions, refused, rest, userId } from './helpers.ts';

const BASE = ['sites.forms.create', 'sites.forms.update'];

export const uses: BindingFile['uses'] = {
  'sites.form.checks.ac1': BASE,
  'sites.form.checks.ac2': BASE,
  'sites.form.checks.ac3': BASE,
  'sites.form.checks.ac4': BASE,
  'sites.form.checks.ac5': [...BASE, 'grants.create'],
};

const PHONE_ONLY = [{ key: 'email', label: 'Email', type: 'email' as const, mapTo: 'contact.email' }, { key: 'phone', label: 'Phone', type: 'phone' as const, mapTo: 'contact.phone' }];

async function recommended(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], id: string) {
  const checks = (await done(expect, rest(h, USER), S.FormsCheck, { id }, 'opening the checks')).checks;
  const one = checks.find((c) => c.level === 'recommendation' && /consent/i.test(c.message));
  if (!one) throw new Error(`no consent recommendation among ${JSON.stringify(checks)}`);
  return one;
}

export default {
  'sites.form.checks.ac1': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', PHONE_ONLY);
    const rec = await recommended(h, expect, quote.id);
    expect.ok(rec.fix.length > 0, 'the recommendation links a fix that adds the consent field');
  },
  'sites.form.checks.ac2': async ({ h, expect }) => {
    const gift = await form(h, expect, 'Donate', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'gift', label: 'Gift', type: 'payment', payment: { donation: { minimum: usd(5) } } }], { paymentAccountId: null });
    const message = refused(expect, await call(rest(h, USER), S.FormUpdate, { id: gift.id, publish: true }), 'invalid_input', 'publishing a payment form with no Payment account', 'publish');
    mentions(expect, message, ['Payment account'], 'publishing is refused until a Payment account is chosen');
    const error = (await done(expect, rest(h, USER), S.FormsCheck, { id: gift.id }, 'opening the checks')).checks.find((c) => c.level === 'error');
    expect.ok(error !== undefined && error.fix.length > 0, 'and the error links to the setting');
  },
  'sites.form.checks.ac3': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', PHONE_ONLY);
    const rec = await recommended(h, expect, quote.id);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormsCheck, { id: quote.id, dismiss: rec.id }), 'dismissing it'));
    expect.equal((await recommended(h, expect, quote.id)).dismissed, false, 'the checks still show');
  },
  'sites.form.checks.ac4': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', PHONE_ONLY);
    const rec = await recommended(h, expect, quote.id);
    await done(expect, rest(h, USER), S.FormsCheck, { id: quote.id, dismiss: rec.id }, 'dismissing it');
    expect.equal((await recommended(h, expect, quote.id)).dismissed, true, 'it stays dismissed for that form');
    const other = await form(h, expect, 'Call back', PHONE_ONLY);
    expect.equal((await recommended(h, expect, other.id)).dismissed, false, 'and only that form');
    const last = await lastEntry(h, quote.id);
    expect.equal([last.principalKind, last.principalId], ['user', userId(h, USER)], 'the Activity log names the User');
  },
  'sites.form.checks.ac5': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', [...PHONE_ONLY, { key: 'kit', label: 'Kit', type: 'payment', payment: { amount: usd(10) } }], { paymentAccountId: null });
    const mine = (await done(expect, rest(h, USER), S.FormsCheck, { id: quote.id }, 'the checks on the screen')).checks;
    const { driver } = await assistant(h, expect);
    const theirs = (await done(expect, driver, S.FormsCheck, { id: quote.id }, 'the assistant asking for the checks')).checks;
    expect.ok(theirs.some((c) => c.level === 'error') && theirs.some((c) => c.level === 'recommendation'), 'it gets one error and one recommendation');
    expect.equal(theirs, mine, 'the same as the screen, each with its fix');
  },
} satisfies Bindings;
