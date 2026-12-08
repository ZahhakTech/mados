// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, bootPayments, oneTime, payAccount, product, sentInvoice, usd, type Price } from './attack-payments.ts';
import {
  GOOD,
  OWNER,
  PNG,
  agreementTree,
  clientTree,
  createTemplate,
  documentRow,
  drawn,
  events,
  field,
  flat,
  heading,
  linkOf,
  makeDocument,
  ok,
  once,
  para,
  pdfText,
  person,
  placed,
  prose,
  read,
  rest,
  row,
  said,
  send,
  settle,
  template,
  text,
  tokenOf,
  tree,
  typed,
  verdict,
  visitor,
  withRole,
  type Doc,
  type Node,
  type Person,
  type Row,
  type Template,
} from './attack-documents-fields.ts';

const DECLINED_CARD = 'tok_fake_declined';
const ADDRESS = '198.51.100.23';

let h: Harness;
let price: Price;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
  await payAccount(h, 'Acme');
  price = oneTime(await product(h, { oneTime: usd(100) }));
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const told = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
const unknownToken = (like: string): string => randomBytes(Math.max(16, like.length)).toString('base64url').slice(0, Math.max(16, like.length));
const unknownId = (): string => '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

const signedCount = (list: string[]) => list.filter((a) => a === 'signed').length;
const unchanged = (r: Row) => ({ status: r.status, signature: r.signature, fills: r.fills, decline_reason: r.decline_reason });

let fixture: Promise<{ doc: Doc; ada: Person; token: string; signed: Row; signedSha: string | null }> | null = null;
function signedOrder() {
  fixture ??= (async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Lovelace', 'Acme', { phone: '+14155550123' });
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    ok(await placed(h, ADDRESS).call('payments.documents.open', { token }), 'Ada opening her link');
    ok(await placed(h, ADDRESS).call('payments.documents.sign', { token, signature: typed('Ada Lovelace'), values: { ...GOOD, notes: '{{contact.phone}}' } }), 'Ada signing with her values');
    const doc = await once(h, sent.id, (d) => d.status === 'completed', 'the order form to complete');
    return { doc, ada, token, signed: await row(h, sent.id, ada.id), signedSha: doc.sha256 };
  })();
  return fixture;
}

describe("a signer's link reaches only its own document, in its own Sub-account", () => {
  it("regression: Acme's link reaches only its own document: from Birch it opens that same document, and on another Agency's host it opens, signs and declines nothing, refused as a link that never existed", async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Byron');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    const fromBirch = ok<{ document: Doc; you: { contactId: string } }>(await visitor(h, 'Birch').call('payments.documents.open', { token }), 'opening it from Birch');
    expect([fromBirch.document.id, fromBirch.you.contactId]).toEqual([sent.id, ada.id]);
    const kestrel = h.anonymous('Kestrel', 'Kestrel').driver('rest');
    const fake = unknownToken(token);
    const calls: [string, Record<string, unknown>][] = [
      ['payments.documents.open', {}],
      ['payments.documents.sign', { signature: typed('Ada Byron'), values: GOOD }],
      ['payments.documents.decline', { reason: 'Not mine' }],
    ];
    for (const [tool, input] of calls) {
      const missing = await kestrel.call(tool, { token: fake, ...input });
      expect(missing.ok, `guard: an unknown token on ${tool}: ${said(missing)}`).toBe(false);
      expect(told(await kestrel.call(tool, { token, ...input })), `${tool} with Acme's token on Kestrel's host`).toBe(told(missing));
    }
    const r = await row(h, sent.id, ada.id);
    expect(unchanged(r), 'nothing signed or declined').toMatchObject({ signature: null, fills: null, decline_reason: null });
    expect(['sent', 'viewed']).toContain(r.status);
    expect((await events(h, sent.id)).filter((a) => a === 'signed' || a === 'declined')).toEqual([]);
  }, 5 * 60_000);

  it("regression: a link opens and signs only its own document: naming another document beside it signs nothing else", async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const [ada, carl] = [await person(h, 'Ada', 'King'), await person(h, 'Carl', 'Gauss')];
    const mine = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const theirs = await send(h, (await makeDocument(h, t.id, [{ contactId: carl.id }])).id);
    const token = tokenOf(linkOf(mine, ada.id));
    const page = ok<{ document: Doc }>(await visitor(h).call('payments.documents.open', { token }), 'Ada opening her link');
    expect(page.document.id).toBe(mine.id);
    expect(JSON.stringify(page).includes(theirs.id) || JSON.stringify(page).includes(carl.email), "her page names nothing of Carl's document").toBe(false);
    await visitor(h).call('payments.documents.sign', { token, id: theirs.id, documentId: theirs.id, signature: typed('Ada King'), values: GOOD });
    await visitor(h).call('payments.documents.decline', { token, id: theirs.id, documentId: theirs.id, reason: 'Wrong one' });
    expect(unchanged(await row(h, theirs.id, carl.id)), "Carl's row").toMatchObject({ status: 'sent', signature: null, fills: null, decline_reason: null });
    expect(signedCount(await events(h, theirs.id)) + (await events(h, theirs.id)).filter((a) => a === 'declined').length, "Carl's document keeps no signature or decline").toBe(0);
  }, 5 * 60_000);

  it("regression: an invoice's pay token is no signing link: open, sign and decline refuse it as an unknown link", async () => {
    const { invoice } = await sentInvoice(h);
    const token = tokenOf(invoice.payUrl);
    const fake = unknownToken(token);
    for (const [tool, input] of [
      ['payments.documents.open', {}],
      ['payments.documents.sign', { signature: typed('Payer') }],
      ['payments.documents.decline', { reason: 'No' }],
    ] as const) {
      const missing = await visitor(h).call(tool, { token: fake, ...input });
      expect(missing.ok, `guard: ${said(missing)}`).toBe(false);
      expect(told(await visitor(h).call(tool, { token, ...input })), tool).toBe(told(missing));
    }
  }, 5 * 60_000);

  it("regression: staff of Birch find none of Acme's documents or templates: get, pdf, templates.get and a document from Acme's template answer as unknown ids, and the list leaves them out", async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Moore');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const inBirch = rest(h, OWNER, 'Birch');
    const lee = rest(h, 'Lee', 'Birch');
    const birchAda = await person(h, 'Ada', 'Birchwood', 'Birch');
    for (const [who, d] of [
      ['Owner in Birch', inBirch],
      ['Lee in Birch', lee],
    ] as const) {
      for (const [tool, acme, missing] of [
        ['payments.documents.get', { id: sent.id }, { id: unknownId() }],
        ['payments.documents.pdf', { id: sent.id }, { id: unknownId() }],
        ['payments.documents.templates.get', { id: t.id }, { id: unknownId() }],
        ['payments.documents.create', { templateId: t.id, contactId: birchAda.id }, { templateId: unknownId(), contactId: birchAda.id }],
        ['payments.documents.withdraw', { id: sent.id }, { id: unknownId() }],
      ] as const) {
        const none = await d.call(tool, missing);
        expect(none.ok, `guard: ${who} ${tool} unknown: ${said(none)}`).toBe(false);
        expect(told(await d.call(tool, acme)), `${who} ${tool} on Acme's`).toBe(told(none));
      }
      const listed = ok<{ documents: { id: string }[] }>(await d.call('payments.documents.list', {}), `${who} listing documents`);
      expect(listed.documents.some((x) => x.id === sent.id), `${who}'s list`).toBe(false);
      const templates = ok<{ templates: { id: string }[] }>(await d.call('payments.documents.templates.list', {}), `${who} listing templates`);
      expect(JSON.stringify(templates).includes(t.id), `${who}'s template list`).toBe(false);
    }
    expect((await read(h, sent.id)).status, 'the document is still sent in Acme').toBe('sent');
  }, 5 * 60_000);
});

describe('a withdrawn document', () => {
  it('regression: its link opens saying it was withdrawn, and sign and decline are refused with nothing written', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Hart');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    ok(await rest(h).call('payments.documents.withdraw', { id: sent.id }), 'the Owner withdrawing it');
    const page = ok<{ closed: string | null; fieldsUrl: string | null }>(await visitor(h).call('payments.documents.open', { token }), 'Ada opening her link');
    expect(page.closed ?? '', 'the page says why').toMatch(/withdrawn/i);
    const before = { row: unchanged(await row(h, sent.id, ada.id)), events: await events(h, sent.id) };
    const signed = await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Hart'), values: GOOD });
    expect(verdict(signed), said(signed)).toBe('invalid_input token');
    expect(said(signed)).toMatch(/withdrawn/i);
    const declined = await visitor(h).call('payments.documents.decline', { token, reason: 'Too late' });
    expect(verdict(declined), said(declined)).toBe('invalid_input token');
    await settle(h);
    expect({ row: unchanged(await row(h, sent.id, ada.id)), events: await events(h, sent.id) }, 'nothing written').toEqual(before);
    expect(before.row.fills).toBeNull();
    expect((await read(h, sent.id)).status).toBe('withdrawn');
  }, 5 * 60_000);
});

describe("tampered values: each refused naming the field, nothing kept", () => {
  let doc: Doc;
  let ada: Person;
  let bob: Person;
  let token: string;
  beforeAll(async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    expect(t.roles).toEqual(['Client', 'Business']);
    [ada, bob] = [await person(h, 'Ada', 'Lovelace'), await person(h, 'Bob', 'Babbage')];
    doc = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id, order: 1, as: 'Client' }, { contactId: bob.id, order: 2, as: 'Business' }])).id);
    token = tokenOf(linkOf(doc, ada.id));
  }, 5 * 60_000);

  const sign = (input: Record<string, unknown>) => visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Lovelace'), ...input });

  const cases: [string, Record<string, unknown>, string][] = [
    ["a value for another role's field", { values: { ...GOOD, 'biz-title': 'Mallory, CEO' } }, 'values.biz-title'],
    ['a value for a field that does not exist', { values: { ...GOOD, nope: 'x' } }, 'values.nope'],
    ['a value for her own signature field by id', { values: { ...GOOD, 'client-sign': 'Ada' } }, 'values.client-sign'],
    ['a tick for a text field', { values: { ...GOOD, company: true } }, 'values.company'],
    ['a number for a text field', { values: { ...GOOD, company: 5 } }, 'values.company'],
    ['words for a checkbox', { values: { ...GOOD, terms: 'yes' } }, 'values.terms'],
    ['a dropdown answer not offered', { values: { ...GOOD, plan: 'Enterprise' } }, 'values.plan'],
    ['a dropdown answer with a trailing space', { values: { ...GOOD, plan: 'Pro ' } }, 'values.plan'],
    ['a required text left out', { values: { plan: 'Pro', terms: true } }, 'values.company'],
    ['a required text of spaces', { values: { ...GOOD, company: '   ' } }, 'values.company'],
    ['a required checkbox not ticked', { values: { ...GOOD, terms: false } }, 'values.terms'],
    ['a required dropdown left empty', { values: { ...GOOD, plan: '' } }, 'values.plan'],
    ['a drawn signature that is an SVG', { values: GOOD, signature: drawn('data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+') }, 'signature.value'],
    ['a drawn signature that is a web address', { values: GOOD, signature: drawn('https://attacker.example/sig.png') }, 'signature.value'],
    ['drawn initials that are a JPEG', { values: GOOD, initials: drawn('data:image/jpeg;base64,/9j/4AAQSkZJRg==') }, 'initials.value'],
    ['a drawn signature with no initials for her initials field', { values: GOOD, signature: drawn(PNG) }, 'initials'],
  ];
  for (const [name, input, path] of cases) {
    it(`regression: ${name} is refused naming ${path}`, async () => {
      const outcome = await sign(input);
      expect(verdict(outcome), said(outcome)).toBe(`invalid_input ${path}`);
    });
  }

  it('regression: after every refusal nothing is kept: her row is unsigned, with no fills, and no signature is in the history', async () => {
    const r = await row(h, doc.id, ada.id);
    expect(unchanged(r)).toMatchObject({ signature: null, fills: null, decline_reason: null });
    expect(['sent', 'viewed']).toContain(r.status);
    expect(signedCount(await events(h, doc.id))).toBe(0);
  });

  it("regression: the right values sign and keep exactly her fields; Bob then filling Ada's field is refused", async () => {
    const signed = await sign({ values: { ...GOOD, notes: '' } });
    expect(signed.ok, said(signed)).toBe(true);
    const r = await row(h, doc.id, ada.id);
    expect(Object.keys(r.fills ?? {}).sort()).toEqual(['client-date', 'client-initials', 'client-sign', 'company', 'plan', 'terms']);
    expect(r.fills).toMatchObject({ company: { text: GOOD.company }, plan: { text: 'Pro' }, terms: { checked: true }, 'client-initials': { text: 'AL' }, 'client-sign': { text: 'Ada Lovelace' } });
    const turned = await once(h, doc.id, (d) => d.recipients.find((x) => x.contactId === bob.id)?.status === 'sent', "Bob's turn");
    const bobToken = tokenOf(linkOf(turned, bob.id));
    const sneaky = await visitor(h).call('payments.documents.sign', { token: bobToken, signature: typed('Bob Babbage'), values: { 'biz-title': 'Bob, Director', company: 'Taken over' } });
    expect(verdict(sneaky), said(sneaky)).toBe('invalid_input values.company');
    expect((await row(h, doc.id, ada.id)).fills, "Ada's fills").toEqual(r.fills);
    expect((await row(h, doc.id, bob.id)).fills).toBeNull();
  }, 5 * 60_000);
});

describe('signing again', () => {
  it('regression: signing twice with the same token changes nothing the second time: no second signature in the history, fills and signature as first given', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Ward');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    ok(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Ward'), values: GOOD }), 'Ada signing');
    const first = await row(h, sent.id, ada.id);
    const again = await visitor(h).call('payments.documents.sign', { token, signature: typed('Mallory Ward'), values: { company: 'Changed Ltd', plan: 'Basic', terms: true, notes: 'second' } });
    const after = await row(h, sent.id, ada.id);
    expect({ fills: after.fills, signature: after.signature, signedAt: after.signed_at?.toISOString() }, `the second sign (${verdict(again)})`).toEqual({ fills: first.fills, signature: first.signature, signedAt: first.signed_at?.toISOString() });
    expect(signedCount(await events(h, sent.id))).toBe(1);
  }, 5 * 60_000);

  it('regression: after the document completed, signing and declining again are refused or kept, and its signed PDF, fills and history stay as they were', async () => {
    const { doc, ada, token, signed, signedSha } = await signedOrder();
    const before = await events(h, doc.id);
    const again = await placed(h, '203.0.113.99').call('payments.documents.sign', { token, signature: drawn(PNG), initials: drawn(PNG), values: { company: 'Forged Holdings', plan: 'Basic', terms: true } });
    const declined = await visitor(h).call('payments.documents.decline', { token, reason: 'Changed my mind' });
    expect(verdict(declined), said(declined)).toBe('invalid_input token');
    await settle(h);
    const now = await row(h, doc.id, ada.id);
    expect({ fills: now.fills, signature: now.signature, status: now.status }, `signing again (${verdict(again)})`).toEqual({ fills: signed.fills, signature: signed.signature, status: 'signed' });
    expect((await documentRow(h, doc.id)).sha256, 'the signed PDF').toBe(signedSha);
    expect(signedCount(await events(h, doc.id)), 'one signature in the history').toBe(signedCount(before));
    expect((await events(h, doc.id)).filter((a) => a === 'completed').length, 'completed once').toBe(1);
  }, 5 * 60_000);

  it('regression: the database refuses changing a signed recipient\'s fills as the app role, while the same UPDATE touching nothing new runs', async () => {
    const { doc, ada } = await signedOrder();
    const ctx = await h.tenant(OWNER, 'Acme');
    const same = await h.db.withTenantClient(ctx, (c) => c.query('UPDATE payments.document_recipients SET fills = fills WHERE document_id = $1 AND contact_id = $2', [doc.id, ada.id]));
    expect(same.rowCount, 'guard: the app role reaches the row').toBe(1);
    let refused = '';
    try {
      await h.db.withTenantClient(ctx, (c) => c.query(`UPDATE payments.document_recipients SET fills = '{"company":{"text":"Forged Holdings"}}'::jsonb WHERE document_id = $1 AND contact_id = $2`, [doc.id, ada.id]));
    } catch (error) {
      refused = (error as Error).message;
    }
    expect(refused).toMatch(/stands as given/);
    expect((await row(h, doc.id, ada.id)).fills).toMatchObject({ company: { text: GOOD.company } });
  }, 5 * 60_000);
});

describe('a Role that may only view documents', () => {
  it('regression: gets no signing links and no addresses or devices in the history, where the Owner sees the address', async () => {
    const { doc } = await signedOrder();
    const mine = await read(h, doc.id);
    expect(mine.history.some((e) => e.address === ADDRESS), `guard: the Owner sees the signer's address: ${JSON.stringify(mine.history)}`).toBe(true);
    const seen = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] } }, async () => {
      const sam = rest(h, 'Sam');
      const got = ok<Doc>(await sam.call('payments.documents.get', { id: doc.id }), 'Sam reading it');
      const listed = ok<{ documents: Doc[] }>(await sam.call('payments.documents.list', {}), 'Sam listing documents').documents.find((d) => d.id === doc.id);
      return [got, listed];
    });
    for (const d of seen) {
      expect(d, 'Sam sees the document').toBeDefined();
      if (!d) continue;
      expect(d.recipients.map((r) => r.url)).toEqual(d.recipients.map(() => null));
      expect(d.history.filter((e) => e.address !== null || e.device !== null)).toEqual([]);
      expect(JSON.stringify(d).includes(ADDRESS)).toBe(false);
    }
  }, 5 * 60_000);

  it("regression: the signed PDF is one sealed record: every Role that may view documents gets byte-identical bytes, the certificate with the signer's address, and a Role that may not view documents gets no file", async () => {
    const { doc } = await signedOrder();
    type Pdf = { pdfBase64: string; sha256: string; signed: boolean };
    const owners = ok<Pdf>(await rest(h).call('payments.documents.pdf', { id: doc.id }), 'the Owner downloading the PDF');
    const viewOnly = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] } }, async () => ok<Pdf>(await rest(h, 'Sam').call('payments.documents.pdf', { id: doc.id }), 'Sam, view only'));
    const sender = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view', 'send'] } }, async () => ok<Pdf>(await rest(h, 'Sam').call('payments.documents.pdf', { id: doc.id }), 'Sam, who may send'));
    const none = await withRole(h, 'Sam', { rights: { contacts: ['view'] } }, () => rest(h, 'Sam').call('payments.documents.pdf', { id: doc.id }));
    expect(owners.signed).toBe(true);
    expect([viewOnly.sha256, sender.sha256]).toEqual([owners.sha256, owners.sha256]);
    expect([viewOnly.pdfBase64 === owners.pdfBase64, sender.pdfBase64 === owners.pdfBase64], 'byte-identical').toEqual([true, true]);
    expect(owners.sha256, 'the document names that same sealed file').toBe(doc.sha256);
    const words = flat((await pdfText(viewOnly.pdfBase64)).join(' '));
    expect(words).toContain('Signingcertificate');
    expect(words, 'the certificate keeps the address').toContain(flat(ADDRESS));
    expect(none.ok ? 'ok' : none.error.code, `no view right: ${said(none)}`).toBe('forbidden');
  }, 5 * 60_000);
});

describe('a hostile template body', () => {
  const SCRIPT = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const LABEL = '<b onmouseover="alert(3)">Company</b>';
  const OPTION = '</option><script>alert(4)</script>';

  it('regression: HTML in text, labels and options stays text: open answers it as text, both PDFs render, and the signer signs with the hostile option', async () => {
    const body = prose(
      tree(
        heading(`Terms ${SCRIPT}`),
        para(text(SCRIPT, [{ type: 'bold' }])),
        para(field({ id: 'company', kind: 'text', role: 'Client', required: true, label: LABEL })),
        para(field({ id: 'pick', kind: 'dropdown', role: 'Client', required: true, label: SCRIPT, options: ['Basic', OPTION] })),
        para(field({ id: 'sign', kind: 'signature', role: 'Client', label: SCRIPT })),
      ),
    );
    const t = await template(h, { body });
    expect(t.signingFields.find((f) => f.id === 'company')?.label).toBe(LABEL);
    const ada = await person(h, 'Ada', 'Script');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    const page = ok<{ content: unknown; signingFields: { label: string; options: string[] }[] }>(await visitor(h).call('payments.documents.open', { token }), 'Ada opening it');
    const answered = JSON.stringify(page.content);
    expect(answered).toContain(JSON.stringify(SCRIPT).slice(1, -1));
    expect(page.signingFields.some((f) => f.options.includes(OPTION))).toBe(true);
    const shown = ok<{ pdfBase64: string }>(await rest(h).call('payments.documents.pdf', { id: sent.id }), 'the PDF as sent');
    expect(flat((await pdfText(shown.pdfBase64)).join(' '))).toContain(flat('<script>alert(1)</script>'));
    const signed = await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada <i>Script</i>'), values: { company: SCRIPT, pick: OPTION } });
    expect(signed.ok, said(signed)).toBe(true);
    const done = await once(h, sent.id, (d) => d.status === 'completed', 'the hostile document to complete');
    const final = ok<{ pdfBase64: string; signed: boolean }>(await rest(h).call('payments.documents.pdf', { id: done.id }), 'the signed PDF');
    expect(final.signed).toBe(true);
    expect(flat((await pdfText(final.pdfBase64)).join(' '))).toContain(flat(OPTION));
  }, 5 * 60_000);

  const badLinks = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', 'vbscript:msgbox(1)', 'file:///etc/passwd', 'https://ok.example/" onmouseover="alert(1)', '//attacker.example/x'];
  it('regression: a link that is not http(s), mailto or tel is refused; a plain https link is kept', async () => {
    const said_: Record<string, string> = {};
    for (const href of badLinks) {
      const outcome = await createTemplate(h, { body: prose(tree(para(text('Read the terms', [{ type: 'link', attrs: { href } }])))) });
      said_[href] = outcome.ok ? 'ok' : `${outcome.error.code}`;
    }
    expect(said_).toEqual(Object.fromEntries(badLinks.map((l) => [l, 'invalid_input'])));
    const fine = await createTemplate(h, { body: prose(tree(para(text('Read the terms', [{ type: 'link', attrs: { href: 'https://example.com/terms' } }])))) });
    expect(fine.ok, said(fine)).toBe(true);
  }, 5 * 60_000);

  it("regression: a remote image in the template is never answered to the signer (a data: picture is), and an SVG picture is refused", async () => {
    const svg = await createTemplate(h, { body: prose(tree({ type: 'image', attrs: { src: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+' } })) });
    expect(verdict(svg).split(' ')[0], said(svg)).toBe('invalid_input');
    const t = await template(h, {
      body: prose(tree(para(text('Our logo')), { type: 'image', attrs: { src: 'https://attacker.example/pixel.png?who=signer' } }, { type: 'image', attrs: { src: PNG } }, para(field({ id: 'sign', kind: 'signature', role: 'Client' })))),
    });
    const ada = await person(h, 'Ada', 'Pixel');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const page = ok<{ content: unknown }>(await visitor(h).call('payments.documents.open', { token: tokenOf(linkOf(sent, ada.id)) }), 'Ada opening it');
    const answered = JSON.stringify(page.content);
    expect(page.content, 'the page has the written document').not.toBeNull();
    expect(answered, 'the data: picture is answered').toContain(PNG);
    expect(answered.includes('attacker.example'), 'the remote picture').toBe(false);
    expect(/"src":"https?:/i.test(answered), 'no picture from the network').toBe(false);
  }, 5 * 60_000);

  it('regression: oversized trees are refused: nested past 16 deep, and more than 300 fields', async () => {
    let deep: Node = para(text('bottom'));
    for (let i = 0; i < 10; i++) deep = { type: 'bulletList', content: [{ type: 'listItem', content: [deep] }] };
    const nested = await createTemplate(h, { body: prose(tree(deep)) });
    expect(verdict(nested).split(' ')[0], said(nested)).toBe('invalid_input');
    expect(said(nested)).toMatch(/nest/i);
    const many = await createTemplate(h, { body: prose(tree(para(...Array.from({ length: 301 }, (_, i) => field({ id: `f${i}`, kind: 'checkbox', role: 'Client', required: false, label: `Box ${i}` }))))) });
    expect(verdict(many).split(' ')[0], said(many)).toBe('invalid_input');
    expect(said(many)).toMatch(/300 fields/);
  }, 5 * 60_000);

  it('regression: more than 20,000 nodes are refused', async () => {
    const huge = await createTemplate(h, { body: prose(tree(...Array.from({ length: 20_001 }, () => ({ type: 'horizontalRule' })))) });
    expect(huge.ok, said(huge)).toBe(false);
  }, 5 * 60_000);

  it('regression: two prose components sharing a field id are accepted', async () => {
    const twice = await createTemplate(h, { body: prose(tree(para(field({ id: 'company', kind: 'text', role: 'Client', label: 'Company' }))), tree(para(field({ id: 'company', kind: 'text', role: 'Business', label: 'Company' })))) });
    expect(verdict(twice).split(' ')[0], said(twice)).toBe('invalid_input');
  }, 5 * 60_000);

  it("regression: a field hidden in a node's attrs, outside what the allow-list walks, is accepted as a required field the page never shows", async () => {
    const body = prose(tree({ type: 'paragraph', attrs: { ghost: field({ id: 'ghost', kind: 'text', role: 'Client', required: true, label: 'Hidden' }) }, content: [text('Plain words')] }, para(field({ id: 'sign', kind: 'signature', role: 'Client' }))));
    const made = await createTemplate(h, { body });
    if (made.ok) expect((made.data as Template).signingFields.map((f) => f.id), 'its fields').toEqual(['sign']);
    else expect(made.error.code).toBe('invalid_input');
  }, 5 * 60_000);

  it('regression: a field of no known kind hidden beside a node makes templates.create answer internal', async () => {
    const body = prose(tree({ type: 'paragraph', content: [text('Plain words')], extra: field({ id: 'odd', kind: 'script', role: 'Client', required: true }) }, para(field({ id: 'sign', kind: 'signature', role: 'Client' }))));
    const made = await createTemplate(h, { body });
    expect(made.ok ? 'ok' : made.error.code, said(made)).not.toBe('internal');
  }, 5 * 60_000);
});

describe('money on a document with fields', () => {
  const selling = (payment: 'on-sign' | 'invoice-after', body = prose(clientTree([{ type: 'lineItems' }, { type: 'totals' }]))) => template(h, { body, items: [{ priceId: price.id, quantity: 1 }], payment });
  const charges = (mark: number) => h.fakes.payments.sent.slice(mark).filter((c) => c.amountMicros === 100_000_000).length;

  it('regression: signing with values and a card pays once; signing again with a card charges nothing more', async () => {
    const t = await selling('on-sign');
    const ada = await person(h, 'Ada', 'Payne');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    const mark = h.fakes.payments.sent.length;
    const signed = ok<{ payment: { paid: boolean } | null }>(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Payne'), values: GOOD, card: CARD }), 'Ada signing and paying');
    expect(signed.payment?.paid).toBe(true);
    await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Payne'), values: GOOD, card: CARD });
    const done = await once(h, sent.id, (d) => d.status === 'completed', 'the paid document to complete');
    expect(charges(mark)).toBe(1);
    expect((await row(h, done.id, ada.id)).fills).toMatchObject({ company: { text: GOOD.company } });
  }, 5 * 60_000);

  it('regression: a declined card keeps the signature and fills and the document waits; paying again with other values charges once and keeps the first fills', async () => {
    const t = await selling('on-sign');
    const ada = await person(h, 'Ada', 'Decline');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    const mark = h.fakes.payments.sent.length;
    const declined = ok<{ status: string; payment: { paid: boolean } | null }>(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Decline'), values: GOOD, card: DECLINED_CARD }), 'Ada signing with a declined card');
    expect([declined.payment?.paid, declined.status]).toEqual([false, 'awaiting-payment']);
    const kept = await row(h, sent.id, ada.id);
    expect([kept.status, kept.fills?.['company']]).toEqual(['signed', expect.objectContaining({ text: GOOD.company })]);
    expect(charges(mark)).toBe(0);
    const paid = ok<{ payment: { paid: boolean } | null }>(await visitor(h).call('payments.documents.sign', { token, signature: typed('Mallory'), values: { company: 'Other Ltd', plan: 'Basic', terms: true }, card: CARD }), 'Ada paying again');
    expect(paid.payment?.paid).toBe(true);
    await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Decline'), card: CARD });
    await once(h, sent.id, (d) => d.status === 'completed', 'the document to complete once paid');
    expect(charges(mark)).toBe(1);
    const now = await row(h, sent.id, ada.id);
    expect({ fills: now.fills, signature: now.signature }).toEqual({ fills: kept.fills, signature: kept.signature });
  }, 5 * 60_000);

  it('regression: two payments sent at once after a decline charge once', async () => {
    const t = await selling('on-sign');
    const ada = await person(h, 'Ada', 'Twice');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const token = tokenOf(linkOf(sent, ada.id));
    const mark = h.fakes.payments.sent.length;
    ok(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Twice'), values: GOOD, card: DECLINED_CARD }), 'a declined card first');
    const both = await Promise.all([1, 2].map(() => visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Twice'), card: CARD })));
    await once(h, sent.id, (d) => d.status === 'completed', 'the document to complete');
    expect(charges(mark), both.map(verdict).join(' / ')).toBe(1);
  }, 5 * 60_000);

  it("regression: 'invoice-after' makes one invoice, to the last signer, once both roles signed with their fields", async () => {
    const t = await selling('invoice-after', prose(agreementTree([{ type: 'lineItems' }, { type: 'totals' }])));
    const [ada, bob] = [await person(h, 'Ada', 'Invoice'), await person(h, 'Bob', 'Invoice')];
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id, order: 1 }, { contactId: bob.id, order: 2 }])).id);
    expect(sent.recipients.map((r) => r.as)).toEqual(['Client', 'Business']);
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, ada.id)), signature: typed('Ada Invoice'), values: GOOD }), 'Ada signing');
    const turned = await once(h, sent.id, (d) => d.recipients.find((r) => r.contactId === bob.id)?.status === 'sent', "Bob's turn");
    const bobToken = tokenOf(linkOf(turned, bob.id));
    ok(await visitor(h).call('payments.documents.sign', { token: bobToken, signature: typed('Bob Invoice'), values: { 'biz-title': 'Bob Invoice, Director' } }), 'Bob signing');
    await visitor(h).call('payments.documents.sign', { token: bobToken, signature: typed('Bob Invoice'), values: { 'biz-title': 'Bob Invoice, Director' } });
    const done = await once(h, sent.id, (d) => d.status === 'completed' && d.invoiceId !== null, 'the document to complete with its invoice');
    await settle(h);
    const { rows } = await h.pools.admin.query<{ id: string; contact_id: string }>('SELECT id, contact_id FROM payments.invoices WHERE contact_id = ANY($1::uuid[])', [[ada.id, bob.id]]);
    expect(rows).toEqual([{ id: done.invoiceId, contact_id: bob.id }]);
  }, 5 * 60_000);
});

describe('the signed PDF', () => {
  it("regression: ends with a signing certificate naming the recipient's email and the address she signed from, and a merge field typed into a value prints as typed", async () => {
    const { doc, ada } = await signedOrder();
    const pdf = ok<{ pdfBase64: string; signed: boolean }>(await rest(h).call('payments.documents.pdf', { id: doc.id }), 'the signed PDF');
    expect(pdf.signed).toBe(true);
    const pages = await pdfText(pdf.pdfBase64);
    const last = flat(pages.at(-1) ?? '');
    expect(last).toContain('Signingcertificate');
    expect(last).toContain(flat(ada.email));
    expect(last).toContain(ADDRESS);
    const all = flat(pages.join(' '));
    expect(all).toContain(flat('{{contact.phone}}'));
    expect(all.includes('4155550123'), "Ada's phone filled in from her typed value").toBe(false);
  }, 5 * 60_000);
});

describe('edges of who signs what', () => {
  let viewed: { doc: Doc; vic: Person; ada: Person };
  let proto: { doc: Doc; ada: Person };
  beforeAll(async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const [ada, vic] = [await person(h, 'Ada', 'Signer'), await person(h, 'Vic', 'Viewer')];
    viewed = { doc: await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }, { contactId: vic.id, role: 'viewer' }])).id), vic, ada };
    const words = await template(h, {
      body: prose(tree(para(field({ id: 'constructor', kind: 'text', role: 'Client', required: false, label: 'Reference' })), para(field({ id: 'toString', kind: 'checkbox', role: 'Client', required: false, label: 'Newsletter' })), para(field({ id: 'sign', kind: 'signature', role: 'Client' })))),
    });
    const other = await person(h, 'Ada', 'Proto');
    proto = { doc: await send(h, (await makeDocument(h, words.id, [{ contactId: other.id }])).id), ada: other };
  }, 5 * 60_000);

  it("regression: a viewer's link declines the whole document for its signers", async () => {
    const declined = await visitor(h).call('payments.documents.decline', { token: tokenOf(linkOf(viewed.doc, viewed.vic.id)), reason: 'I only read it' });
    expect(verdict(declined), said(declined)).toBe('invalid_input token');
  }, 5 * 60_000);

  it("regression: after a viewer's decline the signer can no longer sign", async () => {
    const signed = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(viewed.doc, viewed.ada.id)), signature: typed('Ada Signer'), values: GOOD });
    expect(verdict(signed), said(signed)).toBe('ok');
  }, 5 * 60_000);

  it('regression: a drawn signature whose bytes are no picture is refused, or the document still completes', async () => {
    const t = await template(h, { body: prose(clientTree()) });
    const ada = await person(h, 'Ada', 'Bytes');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const signed = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, ada.id)), signature: drawn('data:image/png;base64,AAAA'), values: GOOD });
    if (!signed.ok) {
      expect(verdict(signed)).toBe('invalid_input signature.value');
      return;
    }
    const done = await once(h, sent.id, (d) => d.status === 'completed', 'the document signed with no picture to complete');
    expect(done.sha256).not.toBeNull();
  }, 5 * 60_000);

  it("regression: an optional field whose id is an object's own word ('constructor') cannot be left empty", async () => {
    const signed = await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(proto.doc, proto.ada.id)), signature: typed('Ada Proto') });
    expect(verdict(signed), said(signed)).toBe('ok');
  }, 5 * 60_000);
});

describe('the business signing its own role, and withdrawing after a signature', () => {
  type Business = { role: string; signedBy: string | null; signedAt: string | null; fields: { id: string }[] } | null;
  type WithBusiness = Doc & { business: Business; withdrawReason: string | null };
  const BIZ = { 'biz-title': 'Jordan Reyes, Director' } as const;

  async function businessDoc(last: string, options: { send?: boolean; payment?: 'on-sign' } = {}): Promise<{ doc: WithBusiness; ada: Person; token: string }> {
    const body = prose(agreementTree(options.payment ? [{ type: 'lineItems' }, { type: 'totals' }] : []));
    const t = await template(h, { body, ...(options.payment ? { items: [{ priceId: price.id, quantity: 1 }], payment: options.payment } : {}) });
    const ada = await person(h, 'Ada', last);
    const made = ok<WithBusiness>(await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id }], businessRole: 'Business' }), 'making a document the business signs too');
    if (options.send === false) return { doc: made, ada, token: '' };
    const sent = (await send(h, made.id)) as WithBusiness;
    return { doc: sent, ada, token: tokenOf(linkOf(sent, ada.id)) };
  }
  const getDoc = async (id: string) => ok<WithBusiness>(await rest(h).call('payments.documents.get', { id }), 'reading it');
  const senderRow = async (id: string) =>
    (await h.pools.admin.query<{ sender_fills: unknown; sender_signature: unknown; sender_signed_at: Date | null }>('SELECT sender_fills, sender_signature, sender_signed_at FROM payments.documents WHERE id = $1', [id])).rows[0];
  const countersign = (id: string, input: Record<string, unknown> = {}) => rest(h).call('payments.documents.countersign', { id, signature: typed('Jordan Reyes'), values: BIZ, ...input });

  it('regression: the recipient signs, the document waits for the business, a User countersigns and it completes; the certificate lists the business', async () => {
    const { doc, ada, token } = await businessDoc('Countersign');
    expect([doc.recipients[0]?.as, doc.business?.role, doc.business?.signedAt, doc.business?.fields.map((f) => f.id)]).toEqual(['Client', 'Business', null, ['biz-title', 'biz-sign']]);
    ok(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Countersign'), values: GOOD }), 'Ada signing');
    await settle(h);
    const waiting = await getDoc(doc.id);
    expect([waiting.status, waiting.recipients[0]?.status, waiting.sha256], 'it waits for the business').toEqual(['sent', 'signed', null]);
    const signed = await countersign(doc.id);
    expect(signed.ok, said(signed)).toBe(true);
    const done = (await once(h, doc.id, (d) => d.status === 'completed', 'the document to complete after the countersignature')) as WithBusiness;
    expect([done.business?.signedBy !== null, done.business?.signedAt !== null]).toEqual([true, true]);
    const pdf = ok<{ pdfBase64: string; signed: boolean }>(await rest(h).call('payments.documents.pdf', { id: doc.id }), 'the signed PDF');
    const pages = await pdfText(pdf.pdfBase64);
    const last = flat(pages.at(-1) ?? '');
    expect(last).toContain('Signingcertificate');
    expect(last).toContain(flat('The business'));
    expect(last).toContain(flat(ada.email));
    const all = flat(pages.join(' '));
    expect(all).toContain(flat(BIZ['biz-title']));
    expect(all).toContain(flat(GOOD.company));
  }, 5 * 60_000);

  it('regression: countersign is refused for a connected assistant, a visitor and a Role that may only view documents, and nothing is signed', async () => {
    const { doc } = await businessDoc('Agents');
    const assistant = await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('payments.documents.countersign', { id: doc.id, signature: typed('Jordan Reyes'), values: BIZ });
    expect(assistant.ok, `the assistant: ${said(assistant)}`).toBe(false);
    const stranger = await visitor(h).call('payments.documents.countersign', { id: doc.id, signature: typed('Jordan Reyes'), values: BIZ });
    expect(stranger.ok, `a visitor: ${said(stranger)}`).toBe(false);
    const viewer = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] } }, () => rest(h, 'Sam').call('payments.documents.countersign', { id: doc.id, signature: typed('Sam'), values: BIZ }));
    expect(viewer.ok ? 'ok' : viewer.error.code, `Sam: ${said(viewer)}`).toBe('forbidden');
    expect((await senderRow(doc.id))?.sender_signed_at ?? null).toBeNull();
    expect((await events(h, doc.id)).includes('countersigned')).toBe(false);
  }, 5 * 60_000);

  it("regression: countersign refuses another role's field, a required business field left empty and a drawn mark that is no PNG, naming each, and keeps nothing", async () => {
    const { doc } = await businessDoc('Tamper');
    const seen = {
      client: verdict(await countersign(doc.id, { values: { ...BIZ, company: 'Taken over Ltd' } })),
      empty: verdict(await countersign(doc.id, { values: {} })),
      unknown: verdict(await countersign(doc.id, { values: { ...BIZ, nope: 'x' } })),
      svg: verdict(await countersign(doc.id, { signature: drawn('data:image/svg+xml;base64,PHN2Zz4=') })),
    };
    expect(seen).toEqual({ client: 'invalid_input values.company', empty: 'invalid_input values.biz-title', unknown: 'invalid_input values.nope', svg: 'invalid_input signature.value' });
    expect((await senderRow(doc.id))?.sender_signed_at ?? null).toBeNull();
  }, 5 * 60_000);

  it("regression: the recipient cannot fill the business's fields", async () => {
    const { token } = await businessDoc('Overreach');
    const signed = await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Overreach'), values: { ...GOOD, 'biz-title': 'Ada, for the business' } });
    expect(verdict(signed), said(signed)).toBe('invalid_input values.biz-title');
  }, 5 * 60_000);

  it('regression: countersigning twice is kept: the second changes nothing', async () => {
    const { doc } = await businessDoc('Twice');
    ok(await countersign(doc.id), 'the first countersignature');
    const first = await senderRow(doc.id);
    const again = await countersign(doc.id, { signature: typed('Mallory'), values: { 'biz-title': 'Mallory, Owner' } });
    expect(again.ok, said(again)).toBe(true);
    expect(await senderRow(doc.id)).toEqual(first);
    expect((await events(h, doc.id)).filter((a) => a === 'countersigned').length).toBe(1);
  }, 5 * 60_000);

  it('regression: countersign on a document with no business role is refused', async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const ada = await person(h, 'Ada', 'Norole');
    const sent = await send(h, (await makeDocument(h, t.id, [{ contactId: ada.id }])).id);
    const outcome = await countersign(sent.id);
    expect(verdict(outcome), said(outcome)).toBe('invalid_input id');
  }, 5 * 60_000);

  it('regression: businessRole naming a role a recipient takes, or no role of the template, is refused and makes nothing', async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const ada = await person(h, 'Ada', 'Clash');
    const before = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM payments.documents WHERE template_id = $1', [t.id])).rows[0]?.n;
    const taken = await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id, as: 'Business' }], businessRole: 'Business' });
    const missing = await rest(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id }], businessRole: 'Landlord' });
    expect({ taken: verdict(taken), missing: verdict(missing) }).toEqual({ taken: 'invalid_input businessRole', missing: 'invalid_input businessRole' });
    expect((await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM payments.documents WHERE template_id = $1', [t.id])).rows[0]?.n).toBe(before);
  }, 5 * 60_000);

  it("regression: withdrawn after the client signed, with a reason: her link shows it, she is told, her signature stands, and countersign is then refused", async () => {
    const { doc, ada, token } = await businessDoc('Withdrawn');
    ok(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Withdrawn'), values: GOOD }), 'Ada signing');
    const signedRow = await row(h, doc.id, ada.id);
    const reason = 'The prices changed; a new copy follows.';
    const mark = h.fakes.email.sent.length;
    const out = ok<WithBusiness>(await rest(h).call('payments.documents.withdraw', { id: doc.id, reason }), 'withdrawing after her signature');
    expect([out.status, out.withdrawReason]).toEqual(['withdrawn', reason]);
    const page = ok<{ closed: string | null }>(await visitor(h).call('payments.documents.open', { token }), 'Ada opening her link');
    expect(page.closed ?? '').toContain(reason);
    await settle(h);
    const told_ = h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(ada.email));
    expect(told_.some((m) => `${m.text ?? ''} ${m.html ?? ''}`.includes(reason)), `the email to her: ${JSON.stringify(told_.map((m) => m.subject))}`).toBe(true);
    expect(unchanged(await row(h, doc.id, ada.id))).toEqual(unchanged(signedRow));
    const late = await countersign(doc.id);
    expect(verdict(late), said(late)).toBe('invalid_input id');
  }, 5 * 60_000);

  it('regression: withdraw is refused once a payment was taken on signing, and the document stays as it was', async () => {
    const { doc, token } = await businessDoc('Paid', { payment: 'on-sign' });
    const paid = ok<{ payment: { paid: boolean } | null }>(await visitor(h).call('payments.documents.sign', { token, signature: typed('Ada Paid'), values: GOOD, card: CARD }), 'Ada signing and paying');
    expect(paid.payment?.paid).toBe(true);
    await settle(h);
    const before = await getDoc(doc.id);
    expect(before.status, 'guard: it waits for the business').toBe('sent');
    const refused = await rest(h).call('payments.documents.withdraw', { id: doc.id, reason: 'Changed our mind' });
    expect(verdict(refused), said(refused)).toBe('invalid_input id');
    expect(said(refused)).toMatch(/refund/i);
    expect((await documentRow(h, doc.id)).status).toBe('sent');
    const mark = h.fakes.payments.sent.length;
    ok(await countersign(doc.id), 'the business countersigning');
    await once(h, doc.id, (d) => d.status === 'completed', 'the paid document to complete once countersigned');
    expect(h.fakes.payments.sent.length - mark, 'no further charge').toBe(0);
  }, 5 * 60_000);
});
