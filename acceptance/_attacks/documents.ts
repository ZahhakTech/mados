// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { c, doc, has, readPdf } from '../builder/helpers.ts';
import { OWNER, usd } from '../_support/money.ts';
import { P, oneTime, paymentAccount, product, tokenOf, visitor } from '../_support/payments.ts';
import { rest, withRole } from '../_support/steps.ts';
import { signBeforeTurn } from '../payments/documents.spec.ts';

const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

type Sent = { recipients: { contactId: string; url: string | null }[] };

async function sentLease(h: Harness, expect: Expect): Promise<{ documentId: string; contactId: string; links: string[] }> {
  const owner = rest(h, OWNER);
  await paymentAccount(h, expect);
  const stamp = randomUUID().slice(0, 6);
  const p = await product(h, expect, { name: `Lease ${stamp}`, oneTime: usd(10), monthly: null });
  const carl = expect.done<{ id: string }>(await owner.call('contacts.create', { firstName: 'Carl', email: `carl.${stamp}@example.com` }), 'Carl, owned by no one');
  const body = doc('print', [c('heading', { text: 'Lease for {{contact.first_name}}' }), c('signature', { signer: 'Client' })]);
  const template = expect.done<{ id: string }>(await owner.call('payments.documents.templates.create', { title: `Lease ${stamp}`, body, items: [{ priceId: oneTime(p).id, quantity: 1 }], payment: 'none' }), 'a lease template');
  const made = expect.done<{ id: string }>(await owner.call('payments.documents.create', { templateId: template.id, contactId: carl.id }), "Carl's lease");
  expect.done(await owner.call('payments.documents.send', { ids: [made.id], channels: ['email'] }), 'sending it');
  const read = expect.done<Sent>(await owner.call('payments.documents.get', { id: made.id }), 'the owner reading the lease');
  const links = read.recipients.flatMap((r) => (r.url === null ? [] : [r.url]));
  expect.ok(links.length > 0, 'the owner sees the signing link');
  return { documentId: made.id, contactId: carl.id, links };
}

const code = (outcome: { ok: boolean; error?: { code: string } }) => (outcome.ok ? 'ok' : (outcome.error?.code ?? 'refused'));

const checks: AttackChecks = {
  async 'a later signer opening their link before their turn'({ h, expect }) {
    await signBeforeTurn(h, expect);
  },

  async "a Role that sees only its own Contacts reading another Contact's document"({ h, expect }) {
    const { documentId, contactId, links } = await sentLease(h, expect);
    return withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] }, onlyAssigned: true }, async () => {
      const sam = rest(h, 'Sam');
      const missing = await sam.call('payments.documents.get', { id: MISSING });
      const got = await sam.call('payments.documents.get', { id: documentId });
      const pdf = await sam.call('payments.documents.pdf', { id: documentId });
      const listed = expect.done<{ documents: { id: string }[] }>(await sam.call('payments.documents.list', {}), 'listing documents');
      return {
        contact: code(await sam.call('contacts.get', { id: contactId })),
        get: code(got),
        sameAsMissing: JSON.stringify(got).split(documentId).join(MISSING) === JSON.stringify(missing),
        pdf: code(pdf),
        listed: listed.documents.some((d) => d.id === documentId),
        answeredLinks: links.some((u) => JSON.stringify([got, pdf, listed]).includes(u)),
      };
    });
  },

  async 'a Role that may only view documents reading one it sees'({ h, expect }) {
    const { documentId } = await sentLease(h, expect);
    const urls = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] } }, async () =>
      expect.done<Sent>(await rest(h, 'Sam').call('payments.documents.get', { id: documentId }), 'Sam reading the lease he may see').recipients.map((r) => r.url),
    );
    const first = urls.find((u): u is string => u !== null);
    const signed = first === undefined ? null : await visitor(h).call('payments.documents.sign', { token: tokenOf(first), signature: { kind: 'typed', value: 'Carl' } });
    return { recipients: urls.length, urls, signed: signed === null ? 'nothing to sign with' : code(signed) };
  },

  async 'a Role that may manage settings but not send documents reading the Activity log after one is sent'({ h, expect }) {
    const { documentId, links } = await sentLease(h, expect);
    const tokens = links.map(tokenOf);
    return withRole(h, 'Sam', { rights: { settings: ['view', 'manage-settings'], contacts: ['view'], payments: ['view'] } }, async () => {
      const sam = rest(h, 'Sam');
      const whole = await sam.call('activity-log.list', { limit: 200 });
      const own = await sam.call('activity-log.list', { recordId: documentId });
      const read = JSON.stringify([whole, own]);
      const found = tokens.find((t) => t !== '' && read.includes(t));
      const signed = found === undefined ? null : await visitor(h).call('payments.documents.sign', { token: found, signature: { kind: 'typed', value: 'Carl' } });
      return { read: code(whole), tokenInLog: found !== undefined, signed: signed === null ? 'nothing to sign with' : code(signed) };
    });
  },

  async "a script approved for payments.view reading a sent document in the tab of a User who may send documents"({ h, expect }) {
    const { documentId, links } = await sentLease(h, expect);
    const tokens = links.map(tokenOf);
    const account = h.as(OWNER, { subAccount: null }).driver('rest');
    const script = expect.done<{ id: string }>(
      await account.call('scripts.create', { name: `Documents ${randomUUID().slice(0, 6)}`, source: 'app.ready();', scopes: ['payments.view', 'contacts.view'], hosts: [], slots: [] }),
      'the Owner adding a script that may view Payments',
    );
    try {
      const owner = rest(h, OWNER);
      const got = await owner.call('scripts.tools.call', { scriptId: script.id, name: 'payments.documents.get', input: { id: documentId } });
      const listed = await owner.call('scripts.tools.call', { scriptId: script.id, name: 'payments.documents.list', input: {} });
      const answered = JSON.stringify([got, listed]);
      return { got: code(got), listed: code(listed), linkReached: tokens.some((t) => t !== '' && answered.includes(t)) };
    } finally {
      expect.done(await account.call('scripts.switches.set', { id: script.id, on: false }), 'turning the script off');
    }
  },

  async 'a document signed after its price and Contact changed'({ h, expect }) {
    const owner = rest(h, OWNER);
    await paymentAccount(h, expect);
    const stamp = randomUUID().slice(0, 6);
    const p = await product(h, expect, { name: `Retainer ${stamp}`, oneTime: usd(100), monthly: null });
    const price = oneTime(p);
    const bob = expect.done<{ id: string }>(await owner.call('contacts.create', { firstName: 'Bobby', email: `bobby.${stamp}@example.com` }), 'Bobby');
    const body = doc('print', [c('heading', { text: 'Agreement for {{contact.first_name}}' }), c('line-items'), c('totals'), c('signature', { signer: 'Client' })]);
    const template = expect.done<{ id: string }>(await owner.call('payments.documents.templates.create', { title: `Retainer ${stamp}`, body, items: [{ priceId: price.id, quantity: 1 }], payment: 'on-sign' }), 'an agreement charging on signing');
    const made = expect.done<{ id: string }>(await owner.call('payments.documents.create', { templateId: template.id, contactId: bob.id }), "Bobby's agreement");
    const sent = expect.done<{ documents: { recipients: { url: string | null }[] }[] }>(await owner.call('payments.documents.send', { ids: [made.id], channels: ['email'] }), 'sending it');
    const url = sent.documents[0]?.recipients[0]?.url ?? '';
    const shown = expect.done<{ pdfBase64: string }>(await owner.call('payments.documents.pdf', { id: made.id }), 'the PDF as sent');
    const shownText = (await readPdf(expect, shown.pdfBase64, 'the PDF as sent')).text.join(' ');
    expect.done(await owner.call('payments.products.update', { id: p.id, prices: [{ id: price.id, amount: usd(500) }] }), 'the price raised to 500 after sending');
    expect.done(await owner.call('contacts.update', { id: bob.id, firstName: 'Mallory' }), 'his first name changed after sending');
    const signed = expect.done<{ payment: { payment: { amount: { amountMicros: number } } | null } | null }>(
      await visitor(h).call('payments.documents.sign', { token: tokenOf(url), signature: { kind: 'typed', value: 'Bobby' }, card: P.FAKE_CARD }),
      'Bobby signing and paying by card',
    );
    let signedText = '';
    for (let i = 0; i < 40 && signedText === ''; i++) {
      await h.engine?.settle();
      const got = expect.done<{ pdfBase64: string; signed: boolean }>(await owner.call('payments.documents.pdf', { id: made.id }), 'the signed PDF');
      if (got.signed) signedText = (await readPdf(expect, got.pdfBase64, 'the signed PDF')).text.join(' ');
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return {
      shown: { has100: has(shownText, '100.00'), hasBobby: has(shownText, 'Bobby') },
      charged: signed.payment?.payment?.amount.amountMicros ?? null,
      signed: { has100: has(signedText, '100.00'), has500: has(signedText, '500.00'), hasBobby: has(signedText, 'Bobby'), hasMallory: has(signedText, 'Mallory') },
    };
  },
};

export default checks;
