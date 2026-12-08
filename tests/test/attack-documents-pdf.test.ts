// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness } from '../src/index.ts';
import { readPdfPages } from '../src/pdf.ts';
import { bootPayments, payAccount } from './attack-payments.ts';
import {
  BRAND,
  OWNER,
  PNG,
  agreementTree,
  clientTree,
  createTemplate,
  drawn,
  field,
  heading,
  linkOf,
  makeDocument,
  ok,
  once,
  owner,
  para,
  person,
  prose,
  read,
  rest,
  row,
  said,
  send,
  text,
  tokenOf,
  tree,
  typed,
  type Doc,
  type Node,
  type Person,
} from './attack-documents-fields.ts';

interface Run {
  str: string;
  x: number;
  y: number;
  w: number;
  size: number;
  font: string;
  italic: boolean;
}
interface Laid {
  width: number;
  height: number;
  runs: Run[];
  fills: string[];
}
interface Pdf {
  base64: string;
  sha256: string;
  pages: string[];
  images: number[];
  laid: Laid[];
}

async function laidOut(bytes: Uint8Array): Promise<Laid[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: bytes, verbosity: 0, fontExtraProperties: true });
  const doc = await task.promise;
  const paints = new Set<number>([pdfjs.OPS.fill, pdfjs.OPS.eoFill, pdfjs.OPS.fillStroke, pdfjs.OPS.eoFillStroke]);
  const out: Laid[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const ops = await page.getOperatorList();
      const fills: string[] = [];
      let colour = '#000000';
      ops.fnArray.forEach((fn, i) => {
        const args = ops.argsArray[i] as unknown[] | null;
        if (fn === pdfjs.OPS.setFillRGBColor && typeof args?.[0] === 'string') colour = args[0].toLowerCase();
        else if (paints.has(fn) || (fn === pdfjs.OPS.constructPath && typeof args?.[0] === 'number' && paints.has(args[0]))) fills.push(colour);
      });
      const content = await page.getTextContent();
      const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = page.view;
      const runs: Run[] = [];
      for (const item of content.items) {
        if (!('str' in item) || item.str.trim() === '') continue;
        let font: { name?: string; italic?: boolean } | undefined;
        try {
          font = page.commonObjs.get(item.fontName) as { name?: string; italic?: boolean } | undefined;
        } catch {
          font = undefined;
        }
        const name = font?.name ?? content.styles[item.fontName]?.fontFamily ?? '';
        const [a = 0, b = 0, , , e = 0, f = 0] = item.transform as number[];
        runs.push({ str: item.str, x: e, y: f, w: item.width, size: Math.hypot(a, b), font: name, italic: font?.italic === true || /italic|oblique/i.test(name) });
      }
      out.push({ width: x1 - x0, height: y1 - y0, runs, fills });
    }
  } finally {
    await task.destroy();
  }
  return out;
}

async function pdfOf(base64: string): Promise<Pdf> {
  const copy = () => new Uint8Array(Buffer.from(base64, 'base64'));
  const bytes = copy();
  if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new Error('not a PDF');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { text, images } = await readPdfPages(copy());
  return { base64, sha256, pages: text, images, laid: await laidOut(copy()) };
}

async function download(h: Harness, id: string): Promise<Pdf> {
  return pdfOf(ok<{ pdfBase64: string }>(await rest(h).call('payments.documents.pdf', { id }), 'the Owner downloading the PDF').pdfBase64);
}

const flat = (words: string): string => words.replace(/\s+/g, '');
const certificateOf = (pdf: Pdf): string[] => {
  const start = pdf.pages.findIndex((p) => p.includes('Signing certificate'));
  return start < 0 ? [] : pdf.pages.slice(start);
};
const pageMarks = (page: string): string[] => page.match(/Page \d+ of \d+/g) ?? [];
const dayOf = (at: Date | string): string => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(at));
const hashOf = (address: string): string => createHash('sha256').update(address).digest('hex').slice(0, 16);
const outside = (pdf: Pdf, side: number): string[] =>
  pdf.laid.flatMap((p, i) => p.runs.filter((r) => r.x < side - 1 || r.x + r.w > p.width - side + 1).map((r) => `page ${i + 1}: "${r.str.slice(0, 40)}" at ${r.x.toFixed(1)}..${(r.x + r.w).toFixed(1)} of ${p.width.toFixed(1)}`));

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LONG_AGENT = (() => {
  const base = 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36';
  const tokens = ' [FB_IAB/FB4A;FBAV/489.0.0.40.108;FBBV/678329484;FBDM/{density=2.625,width=1080,height=2340};FBLC/en_GB;FBRV/680015732;FBCR/Vodafone UK;FBMF/samsung;FBBD/samsung;FBPN/com.facebook.katana;FBDV/SM-S918B;FBSV/14;FBOP/1;FBCA/arm64-v8a:;] Instagram 312.0.0.34.111 Android (34/14; 420dpi; 1080x2340; samsung; SM-S918B; dm3q; qcom; en_GB; 548323757)';
  return `${base}${tokens}`.slice(0, 470);
})();

function from(h: Harness, address: string, userAgent: string, place: { city?: string; region?: string; country?: string } = {}) {
  return h.visitor({ brand: BRAND, subAccount: 'Acme', address, userAgent, ...place }).driver;
}

const LISBON = { city: 'Lisbon', region: 'Lisbon', country: 'PT' };
const ADA_ADDRESS = '198.51.100.23';
const BOB_ADDRESS = '198.51.100.77';

const LONG_ITEM = (what: string) => `${what}: the Supplier will carry out the work described in the order form with reasonable skill and care, keep the Client informed of progress each week, and tell the Client in writing of anything that may delay it`;

const listTree = (): Node[] => [
  heading('Obligations', 2),
  {
    type: 'orderedList',
    content: [
      { type: 'listItem', content: [para(text(LONG_ITEM('First obligation')))] },
      { type: 'listItem', content: [para(text(LONG_ITEM('Second obligation')))] },
      { type: 'listItem', content: [para(text(LONG_ITEM('Third obligation')))] },
    ],
  },
  heading('Schedule', 2),
  {
    type: 'orderedList',
    attrs: { start: 9 },
    content: [
      { type: 'listItem', content: [para(text('Ninth clause covers notices'))] },
      { type: 'listItem', content: [para(text('Tenth clause covers governing law'))] },
    ],
  },
  ...Array.from({ length: 14 }, (_, i) => para(text(`Clause ${i + 20}. ${LONG_ITEM('Further terms')}. ${LONG_ITEM('And also')}.`))),
];

interface Signed {
  doc: Doc;
  title: string;
  shown: Pdf;
  signed: Pdf;
}

let h: Harness;
let agreement: Signed & { ada: Person; bob: Person; adaSignedAt: Date; bobSignedAt: Date; owners: Doc };
let busy: Signed & { carl: Person; views: string[]; owners: Doc };
let hostile: Signed & { hubert: Person; noa: Person; grace: Person; email: string; graceAddress: string; owners: Doc; refused: string | null };
let framed: Signed | { refused: string };
let block: Signed | { refused: string };
let invoice: { pages: number; pdf: Pdf; again: Pdf };
let again: { afterView: Pdf; afterDays: Pdf; byOwnerAgain: Pdf };
let business: { name: string; user: { name: string; email: string }; handle: string; real: Signed; handleTyped: Signed; handleDrawn: Signed };

const PALE = '#fde68a';

const broken: Record<string, string> = {};
async function section(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    broken[name] = error instanceof Error ? error.message : String(error);
  }
}

async function named(first: string, last: string, email: string): Promise<Person> {
  const made = ok<{ id: string }>(await owner(h).call('contacts.create', { firstName: first, lastName: last, email }), `adding ${first} ${last}`);
  return { id: made.id, email, name: `${first} ${last}` };
}

async function sent(t: { id: string }, recipients: { contactId: string; as?: string; order?: number }[]): Promise<{ doc: Doc; shown: Pdf }> {
  const doc = await send(h, (await makeDocument(h, t.id, recipients)).id);
  return { doc, shown: await download(h, doc.id) };
}

beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
}, 10 * 60_000);

beforeAll(async () => {
  await section('the pale brand colour', async () => {
    ok(await rest(h, OWNER, null).call('brands.update', { id: h.world.brand(BRAND).id, colours: { primary: PALE } }), 'making the brand colour pale');
  });

  await section('the agreement', async () => {
    const title = `Website services agreement ${randomUUID().slice(0, 6)}`;
    const t = ok<{ id: string }>(await createTemplate(h, { title, body: prose(agreementTree([para(field({ id: 'newsletter', kind: 'checkbox', role: 'Client', required: false, label: 'Send me the newsletter' })), ...listTree()])) }), 'the agreement template');
    const [ada, bob] = [await person(h, 'Ada', 'Lovelace'), await person(h, 'Bob', 'Babbage')];
    const { doc, shown } = await sent(t, [
      { contactId: ada.id, order: 1 },
      { contactId: bob.id, order: 2 },
    ]);
    const adaToken = tokenOf(linkOf(doc, ada.id));
    ok(await from(h, ADA_ADDRESS, IPHONE, LISBON).call('payments.documents.open', { token: adaToken }), 'Ada opening her link');
    ok(
      await from(h, ADA_ADDRESS, IPHONE, LISBON).call('payments.documents.sign', { token: adaToken, signature: typed('A. A. Lovelace'), initials: typed('AAL'), values: { company: 'Lovelace Analytical Ltd', plan: 'Pro', terms: true } }),
      'Ada signing',
    );
    const turned = await once(h, doc.id, (d) => d.recipients.find((r) => r.contactId === bob.id)?.status === 'sent', "Bob's turn");
    const bobToken = tokenOf(linkOf(turned, bob.id));
    ok(await from(h, BOB_ADDRESS, WINDOWS).call('payments.documents.sign', { token: bobToken, signature: drawn(PNG), values: { 'biz-title': 'Bob Babbage, Director' } }), 'Bob signing');
    const done = await once(h, doc.id, (d) => d.status === 'completed', 'the agreement to complete');
    const signed = await download(h, doc.id);
    const adaRow = await row(h, doc.id, ada.id);
    const bobRow = await row(h, doc.id, bob.id);
    if (!adaRow.signed_at || !bobRow.signed_at) throw new Error('a signer has no signed_at');
    agreement = { doc: done, title, shown, signed, ada, bob, adaSignedAt: adaRow.signed_at, bobSignedAt: bobRow.signed_at, owners: await read(h, doc.id) };

    ok(await from(h, ADA_ADDRESS, IPHONE, LISBON).call('payments.documents.open', { token: adaToken }), 'Ada opening the completed document');
    const afterView = await download(h, doc.id);
    await h.clock.advance(3 * 24 * 60 * 60_000);
    const afterDays = await download(h, doc.id);
    again = { afterView, afterDays, byOwnerAgain: await download(h, doc.id) };
  });

  await section('the long history', async () => {
    const title = `Order form ${randomUUID().slice(0, 6)}`;
    const t = ok<{ id: string }>(await createTemplate(h, { title, body: prose(clientTree()) }), 'the order form template');
    const carl = await person(h, 'Carl', 'Gauss');
    const { doc, shown } = await sent(t, [{ contactId: carl.id }]);
    const token = tokenOf(linkOf(doc, carl.id));
    const views: string[] = [];
    for (let i = 1; i <= 70; i++) {
      const address = `203.0.113.${i}`;
      const opened = await from(h, address, IPHONE).call('payments.documents.open', { token });
      if (!opened.ok) {
        await h.clock.advance(60 * 60_000);
        ok(await from(h, address, IPHONE).call('payments.documents.open', { token }), `Carl opening from ${address} after waiting`);
      }
      views.push(address);
    }
    ok(await from(h, '203.0.113.200', IPHONE).call('payments.documents.sign', { token, signature: typed('Carl Gauss'), values: { company: 'Gauss Surveying', plan: 'Basic', terms: true } }), 'Carl signing');
    const done = await once(h, doc.id, (d) => d.status === 'completed', 'the order form to complete');
    busy = { doc: done, title, shown, signed: await download(h, doc.id), carl, views, owners: await read(h, doc.id) };
  });

  await section('the hostile lease', async () => {
    const title = `<b>Lease</b> & "Guarantee" <script>alert(1)</script> for Unit 4, Harbour Mill, ${'Riverside Business Park, '.repeat(6)}${randomUUID().slice(0, 6)}`.slice(0, 250);
    const body = prose(
      tree(
        heading('Lease and guarantee'),
        para(text('Tenant company: '), field({ id: 'company', kind: 'text', role: 'Client', required: true, label: 'Company' })),
        para(field({ id: 'client-sign', kind: 'signature', role: 'Client' })),
        para(field({ id: 'witness-sign', kind: 'signature', role: 'Witness' })),
        para(field({ id: 'guarantor-sign', kind: 'signature', role: 'Guarantor' }), field({ id: 'guarantor-initials', kind: 'initials', role: 'Guarantor' })),
      ),
    );
    const t = ok<{ id: string }>(await createTemplate(h, { title, body }), 'the lease template');
    const email =
      'annabelle.featherstonehaugh-cholmondeley.harrogate.estates.ltd@lettings-and-tenancy.' +
      'accounts-receivable-and-client-relations-department-north-west.'.repeat(3) +
      'harbourmillproperties.co.uk';
    const surname = 'Wolfeschlegelsteinhausenbergerdorffwelchevoralternwarengewissenhaftschaferswessenschafewarenwohlgepflegeundsorgfaltigkeitbeschutzenvonangreifendurchihrraubgierigfeinde';
    let refused: string | null = null;
    let hubert: Person;
    const made = await owner(h).call('contacts.create', { firstName: 'Hubert Blaine', lastName: surname, email });
    if (made.ok) hubert = { id: (made.data as { id: string }).id, email, name: `Hubert Blaine ${surname}` };
    else {
      refused = said(made);
      hubert = await person(h, 'Hubert Blaine', surname);
    }
    const noa = await named('נועה', 'Cohen', `noa.cohen.${randomUUID().slice(0, 6)}@example.com`);
    const grace = await named('Grace', '<b>Hopper</b> <i>&amp;</i>', `grace.hopper.${randomUUID().slice(0, 6)}@example.com`);
    const { doc, shown } = await sent(t, [
      { contactId: hubert.id, as: 'Client' },
      { contactId: noa.id, as: 'Witness' },
      { contactId: grace.id, as: 'Guarantor' },
    ]);
    const graceAddress = '192.0.2.144';
    ok(await from(h, '192.0.2.10', WINDOWS).call('payments.documents.sign', { token: tokenOf(linkOf(doc, hubert.id)), signature: typed(hubert.name.slice(0, 200)), values: { company: '<img src=x onerror=alert(1)> Featherstonehaugh Holdings & Sons "Ltd"' } }), 'Hubert signing');
    ok(await from(h, '192.0.2.20', IPHONE, { city: 'Tel Aviv', region: 'Tel Aviv', country: 'IL' }).call('payments.documents.sign', { token: tokenOf(linkOf(doc, noa.id)), signature: typed('נועה כהן') }), 'Noa signing');
    ok(await from(h, graceAddress, LONG_AGENT, { city: 'Manchester', region: 'England', country: 'GB' }).call('payments.documents.sign', { token: tokenOf(linkOf(doc, grace.id)), signature: typed('Grace <b>Hopper</b>'), initials: typed('GH') }), 'Grace signing');
    const done = await once(h, doc.id, (d) => d.status === 'completed', 'the lease to complete');
    hostile = { doc: done, title, shown, signed: await download(h, doc.id), hubert, noa, grace, email, graceAddress, owners: await read(h, doc.id), refused };
  });

  await section('the framed contract', async () => {
    const title = `Roofing contract ${randomUUID().slice(0, 6)}`;
    const body = {
      format: 1,
      kind: 'print' as const,
      body: [
        { type: 'page-header', children: [{ type: 'text', props: { text: 'Harbour Roofing Ltd, 12 Quay Street' } }] },
        { type: 'prose', props: { doc: clientTree(listTree()) } },
        { type: 'page-footer', children: [{ type: 'page-number' }] },
      ],
    };
    const t = await createTemplate(h, { title, body });
    if (!t.ok) framed = { refused: said(t) };
    else {
      const dora = await person(h, 'Dora', 'Slater');
      const { doc, shown } = await sent(t.data as { id: string }, [{ contactId: dora.id }]);
      ok(await from(h, '198.51.100.90', WINDOWS).call('payments.documents.sign', { token: tokenOf(linkOf(doc, dora.id)), signature: typed('Dora Slater'), values: { company: 'Slater Lofts', plan: 'Pro', terms: true } }), 'Dora signing');
      const done = await once(h, doc.id, (d) => d.status === 'completed', 'the roofing contract to complete');
      framed = { doc: done, title, shown, signed: await download(h, doc.id) };
    }
  });

  await section('the block template', async () => {
    const title = `Consent form ${randomUUID().slice(0, 6)}`;
    const body = {
      format: 1,
      kind: 'print' as const,
      body: [
        { type: 'heading', props: { text: 'Photography consent' } },
        { type: 'text', props: { text: 'I agree that photographs taken at the event may be used on the website.' } },
        { type: 'signature', props: { signer: 'Client' } },
        { type: 'signed-date', props: { signer: 'Client' } },
      ],
    };
    const t = await createTemplate(h, { title, body });
    if (!t.ok) block = { refused: said(t) };
    else {
      const ella = await person(h, 'Ella', 'Fitzgerald');
      const { doc, shown } = await sent(t.data as { id: string }, [{ contactId: ella.id }]);
      ok(await from(h, '198.51.100.91', WINDOWS).call('payments.documents.sign', { token: tokenOf(linkOf(doc, ella.id)), signature: typed('Ella Fitzgerald') }), 'Ella signing');
      const done = await once(h, doc.id, (d) => d.status === 'completed', 'the consent form to complete');
      block = { doc: done, title, shown, signed: await download(h, doc.id) };
    }
  });

  await section('the invoice', async () => {
    await payAccount(h, 'Acme');
    const payer = await person(h, 'Felix', 'Mendelssohn');
    const lines = Array.from({ length: 60 }, (_, i) => ({ description: `Site visit ${i + 1}, roof inspection and report`, unitAmount: { amountMicros: 45_000_000, currency: 'USD' }, quantity: 1 }));
    const draft = ok<{ id: string }>(await owner(h).call('payments.invoices.create', { contactId: payer.id, lines }), 'drafting a long invoice');
    const first = ok<{ pages: number; pdfBase64: string }>(await owner(h).call('payments.invoices.pdf', { id: draft.id }), 'the invoice PDF');
    const second = ok<{ pdfBase64: string }>(await owner(h).call('payments.invoices.pdf', { id: draft.id }), 'the invoice PDF again');
    invoice = { pages: first.pages, pdf: await pdfOf(first.pdfBase64), again: await pdfOf(second.pdfBase64) };
  });

  await section('the business signing', async () => {
    const user = ok<{ user: { id: string; name: string; email: string } | null }>(await rest(h).call('session.get', {}), 'reading who the Owner is').user;
    if (!user) throw new Error('the Owner has no user');
    const { rows } = await h.pools.admin.query<{ name: string }>('SELECT name FROM sub_accounts WHERE id = $1', [h.world.subAccount('Acme').id]);
    const name = rows[0]?.name ?? '';
    const handle = user.email.split('@')[0] ?? '';
    if (name === '' || handle === '') throw new Error('no business name or handle');
    const signedBy = async (signature: { kind: 'typed' | 'drawn'; value: string }, last: string): Promise<Signed> => {
      const title = `Maintenance agreement ${randomUUID().slice(0, 6)}`;
      const t = ok<{ id: string }>(await createTemplate(h, { title, body: prose(agreementTree()) }), 'the countersigned template');
      const client = await person(h, 'Iris', last);
      const made = ok<Doc>(await owner(h).call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: client.id }], businessRole: 'Business' }), 'making a document the business signs');
      const doc = await send(h, made.id);
      const shown = await download(h, doc.id);
      ok(await rest(h).call('payments.documents.countersign', { id: doc.id, signature, values: { 'biz-title': 'Director' } }), 'the Owner signing for the business');
      ok(await from(h, '198.51.100.120', WINDOWS).call('payments.documents.sign', { token: tokenOf(linkOf(doc, client.id)), signature: typed(`Iris ${last}`), values: { company: `${last} Dental`, plan: 'Basic', terms: true } }), 'Iris signing');
      const done = await once(h, doc.id, (d) => d.status === 'completed', 'the countersigned document to complete');
      return { doc: done, title, shown, signed: await download(h, doc.id) };
    };
    const real = await signedBy(typed('Jordan Avery Reed'), 'Whitfield');
    await h.pools.admin.query('UPDATE users SET name = $2 WHERE id = $1', [user.id, handle]);
    try {
      const handleTyped = await signedBy(typed('Morgan Ellis'), 'Calloway');
      const handleDrawn = await signedBy(drawn(PNG), 'Pemberton');
      business = { name, user, handle, real, handleTyped, handleDrawn };
    } finally {
      await h.pools.admin.query('UPDATE users SET name = $2 WHERE id = $1', [user.id, user.name]);
    }
  });
}, 25 * 60_000);

afterAll(async () => {
  await h?.close();
});

it('regression: every document of this file was made, sent, signed and read', () => {
  expect(broken).toEqual({});
});

describe("a written document's frame", () => {
  it("regression: every page of the shown and the signed PDF, the certificate's included, shows 'Page n of N' once, with the right numbers, and the title at its top", () => {
    for (const [what, pdf] of [
      ['shown', agreement.shown],
      ['signed', agreement.signed],
      ['long history, signed', busy.signed],
    ] as const) {
      const n = pdf.pages.length;
      expect(n, `${what}: runs past one page`).toBeGreaterThan(1);
      expect(
        pdf.pages.map((p) => pageMarks(p)),
        what,
      ).toEqual(pdf.pages.map((_, i) => [`Page ${i + 1} of ${n}`]));
    }
    for (const [what, pdf, title] of [
      ['shown', agreement.shown, agreement.title],
      ['signed', agreement.signed, agreement.title],
    ] as const) {
      expect(pdf.pages.map((p) => p.includes(title)), `${what}: the title on every page`).toEqual(pdf.pages.map(() => true));
    }
  });

  it('regression: nothing on any page is drawn past the 2 cm side margins', () => {
    expect(outside(agreement.shown, 56)).toEqual([]);
    expect(outside(agreement.signed, 56)).toEqual([]);
    expect(outside(busy.signed, 56)).toEqual([]);
  });

  it('regression: the shown PDF is the one whose SHA-256 the document names, and the signed one adds the certificate', () => {
    expect(agreement.shown.sha256).toBe(agreement.doc.shownSha256);
    expect(agreement.signed.sha256).toBe(agreement.doc.sha256);
    expect(certificateOf(agreement.shown), 'no certificate before signing').toEqual([]);
    expect(certificateOf(agreement.signed).length).toBeGreaterThan(0);
  });
});

describe('numbered lists', () => {
  it("regression: a numbered list's text reads in order, each number before its item, even when items wrap", () => {
    for (const [what, pdf] of [
      ['shown', agreement.shown],
      ['signed', agreement.signed],
    ] as const) {
      const all = pdf.pages.join(' ');
      const at = (s: string) => all.indexOf(s);
      const order = ['1. First obligation', '2. Second obligation', '3. Third obligation', '9. Ninth clause', '10. Tenth clause'].map(at);
      expect(order.every((i) => i >= 0), `${what}: every numbered item: ${JSON.stringify(order)}`).toBe(true);
      expect([...order].sort((a, b) => a - b), `${what}: in order`).toEqual(order);
      const firstEnd = at('anything that may delay it');
      expect(firstEnd, `${what}: the first item's words`).toBeGreaterThan(order[0] ?? -1);
      expect(firstEnd, `${what}: before the second number`).toBeLessThan(order[1] ?? -1);
    }
  });
});

describe('signatures', () => {
  it("regression: each signature's caption gives the name typed to sign, else the signer's name, then the role and the date", () => {
    const all = agreement.signed.pages.join(' ');
    expect(all, "Ada's caption: what she typed").toContain(`A. A. Lovelace Client · Signed ${dayOf(agreement.adaSignedAt)}`);
    expect(all.includes(`Ada Lovelace Client · Signed`), "Ada's caption: not her Contact's name").toBe(false);
    expect(all, "Bob's caption: he drew, so his name").toContain(`Bob Babbage Business · Signed ${dayOf(agreement.bobSignedAt)}`);
  });

  it('regression: a typed signature is in Dancing Script, inside a box 220 points wide; typed initials inside one 96 wide', () => {
    const runs = agreement.signed.laid.flatMap((p) => p.runs);
    const hand = runs.filter((r) => /dancing/i.test(r.font));
    const mark = hand.find((r) => r.str.includes('A. A. Lovelace'));
    expect(mark, `the typed signature in Dancing Script; fonts of its runs: ${JSON.stringify(runs.filter((r) => r.str.includes('Lovelace')).map((r) => r.font))}`).toBeDefined();
    expect((mark?.x ?? 0) + (mark?.w ?? 0), 'within 220 of the margin').toBeLessThanOrEqual(56 + 220 + 1);
    const initials = hand.find((r) => r.str.trim() === 'AAL');
    expect(initials, `the typed initials in Dancing Script; fonts of its runs: ${JSON.stringify(runs.filter((r) => r.str.trim() === 'AAL').map((r) => r.font))}`).toBeDefined();
    expect((initials?.x ?? 0) + (initials?.w ?? 0), 'within 96 of the margin').toBeLessThanOrEqual(56 + 96 + 1);
    expect(runs.some((r) => /times/i.test(r.font) && r.italic), 'no Times italic left').toBe(false);
  });

  it("regression: initials carry the role and date but no name line, and a drawn signature is a picture on the page with Bob's caption", () => {
    const all = agreement.signed.pages.join(' ');
    expect(all).toMatch(new RegExp(`AAL\\s+Client · Signed ${dayOf(agreement.adaSignedAt)}`));
    const bobPage = agreement.signed.pages.findIndex((p) => p.includes('Bob Babbage Business · Signed'));
    expect(bobPage).toBeGreaterThanOrEqual(0);
    expect(agreement.signed.images[bobPage], 'his drawn signature').toBeGreaterThanOrEqual(1);
  });
});

describe("the business's own signature", () => {
  const countersignedOn = (d: Signed): string => {
    const at = d.doc.history.find((e) => e.action === 'countersigned')?.at;
    if (at === undefined) throw new Error('no countersigned entry in its history');
    return dayOf(at);
  };
  const body = (d: Signed): string => d.signed.pages.slice(0, d.signed.pages.length - certificateOf(d.signed).length).join(' ');
  const withoutEmails = (d: Signed): string => d.signed.pages.join(' ').replace(/[^\s@]+\s?@[^\s@]+/g, ' ');
  const named = (text: string, word: string): boolean => new RegExp(`(^|[^A-Za-z0-9._-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9._-])`).test(text);

  it('regression: under its signature, what the User typed, the role and the date, then "Signed for <Business> by <User>"', () => {
    expect(body(business.real)).toContain(`Jordan Avery Reed Business · Signed ${countersignedOn(business.real)} Signed for ${business.name} by ${business.user.name}`);
  });

  it('regression: a User named by their sign-in handle who typed a name is signed for by the typed name, and the handle is printed nowhere', () => {
    expect(business.handle.length, 'guard: a handle').toBeGreaterThanOrEqual(3);
    expect(body(business.handleTyped)).toContain(`Morgan Ellis Business · Signed ${countersignedOn(business.handleTyped)} Signed for ${business.name} by Morgan Ellis`);
    expect(certificateOf(business.handleTyped.signed).join(' ')).toContain(`Signed for ${business.name} by Morgan Ellis`);
    expect(named(withoutEmails(business.handleTyped), business.handle), `the handle "${business.handle}"`).toBe(false);
  });

  it('regression: a User named by their sign-in handle who drew is "Signed for <Business>" alone, and the handle is printed nowhere', () => {
    const text = body(business.handleDrawn);
    expect(text).toContain(`Business · Signed ${countersignedOn(business.handleDrawn)} Signed for ${business.name}`);
    expect(text.includes(`Signed for ${business.name} by`), 'no one named after "by"').toBe(false);
    expect(named(withoutEmails(business.handleDrawn), business.handle), `the handle "${business.handle}"`).toBe(false);
  });
});

describe('tick boxes', () => {
  const page = (pdf: Pdf): number => pdf.pages.findIndex((p) => p.includes('I accept the terms'));
  const dark = (hex: string): boolean => {
    const n = Number.parseInt(hex.slice(1), 16);
    return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 < 0.35;
  };

  it('regression: a tick box is drawn, with no "[X]" or "[ ]" text, its label beside it, ticked or not', () => {
    for (const [what, pdf] of [
      ['shown', agreement.shown],
      ['signed', agreement.signed],
    ] as const) {
      const all = pdf.pages.join(' ');
      expect(all.match(/\[\s*X?\s*\]/gi) ?? [], what).toEqual([]);
      expect([all.includes('I accept the terms'), all.includes('Send me the newsletter')], `${what}: the labels`).toEqual([true, true]);
      expect(pdf.laid[page(pdf)]?.fills.length ?? 0, `${what}: drawn shapes on the page with the boxes`).toBeGreaterThan(0);
    }
  });

  it("regression: a ticked box is a fixed dark colour, never the brand's pale one", () => {
    const fills = agreement.signed.laid[page(agreement.signed)]?.fills ?? [];
    expect(fills.includes(PALE), `the shapes' colours: ${JSON.stringify([...new Set(fills)])}`).toBe(false);
    expect(fills.some(dark), `a dark tick among: ${JSON.stringify([...new Set(fills)])}`).toBe(true);
    expect((agreement.shown.laid[page(agreement.shown)]?.fills ?? []).includes(PALE), 'the shown PDF').toBe(false);
  });
});

describe('the signing certificate', () => {
  it("regression: keeps every signer's name, email and IP address, and the SHA-256 shown as one unbroken string equal to the document's shownSha256", () => {
    const cert = certificateOf(agreement.signed).join(' ');
    expect(agreement.doc.shownSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cert).toContain(agreement.doc.shownSha256 ?? 'none');
    expect(cert).toContain(agreement.doc.id);
    for (const p of [agreement.ada, agreement.bob]) {
      expect(cert, p.name).toContain(p.name);
      expect(cert, p.email).toContain(p.email);
    }
    expect(cert).toContain(`IP address ${ADA_ADDRESS}`);
    expect(cert).toContain(`IP address ${BOB_ADDRESS}`);
    expect(cert).toMatch(/Recipients 2\b/);
  });

  it('regression: each device is shortened ("Safari 18 on iOS 18.1", the place, the address hash), with no raw user agent in the PDF', () => {
    const cert = certificateOf(agreement.signed).join(' ');
    expect(cert).toContain(`Safari 18 on iOS 18.1 · Lisbon, Lisbon, PT · address hash ${hashOf(ADA_ADDRESS)}`);
    expect(cert).toContain(`Chrome 131 on Windows · address hash ${hashOf(BOB_ADDRESS)}`);
    const whole = flat(agreement.signed.pages.join(' '));
    for (const raw of ['Mozilla/5.0', 'AppleWebKit', 'KHTML', flat(IPHONE), flat(WINDOWS)]) expect(whole.includes(flat(raw)), raw).toBe(false);
  });

  it('regression: payments.documents.get still answers the full user agent to the Owner, who may send documents', () => {
    const ada = agreement.owners.history.filter((e) => e.contactId === agreement.ada.id && e.action === 'signed');
    expect(ada.length).toBe(1);
    expect(ada[0]?.device ?? '').toContain(IPHONE);
    expect(ada[0]?.address).toBe(ADA_ADDRESS);
  });

  it('regression: the recipients table names who signs as what, their part, and what they did when', () => {
    const cert = certificateOf(agreement.signed).join(' ');
    expect(cert).toMatch(/Ada Lovelace .*Client Signer Signed/);
    expect(cert).toMatch(/Bob Babbage .*Business Signer Signed/);
  });
});

describe('a long history', () => {
  it('regression: 70 views flow onto further pages of the certificate with nothing lost, in order, each page numbered', () => {
    const cert = certificateOf(busy.signed);
    expect(cert.length, 'the certificate runs over pages').toBeGreaterThan(1);
    const text = cert.join(' ');
    const seen = [...text.matchAll(/IP address (203\.0\.113\.\d{1,3})(?!\d)/g)].map((m) => m[1]);
    expect(seen).toEqual([...busy.views, '203.0.113.200']);
    const viewed = busy.owners.history.filter((e) => e.action === 'viewed').length;
    expect(viewed, 'the history keeps every view').toBe(70);
    expect((text.match(/\bViewed\b/g) ?? []).length, 'every view printed').toBe(viewed);
    const n = busy.signed.pages.length;
    expect(cert.map(pageMarks)).toEqual(cert.map((_, i) => [`Page ${n - cert.length + i + 1} of ${n}`]));
    expect(cert.at(-1) ?? '', 'the closing statement on the last page').toContain('Each signer agreed to sign electronically');
  });
});

describe('hostile strings', () => {
  it('regression: a 300 character email is taken as a Contact', () => {
    expect(hostile.email.length).toBe(300);
    expect(hostile.refused).toBeNull();
  });

  it('regression: a long unbroken name prints whole in the certificate, wrapped inside its cells', () => {
    const cert = flat(certificateOf(hostile.signed).join(' '));
    expect(cert, 'the long name').toContain(flat(hostile.hubert.name));
  });

  it('regression: a 300 character email prints whole in the certificate', () => {
    const cert = flat(certificateOf(hostile.signed).join(' '));
    expect(cert, 'the long email').toContain(flat(hostile.email));
  });

  it('regression: HTML-like text in a name, the title, a field value and a typed signature prints as typed', () => {
    const cert = flat(certificateOf(hostile.signed).join(' '));
    expect(cert, 'the HTML-like name').toContain(flat(hostile.grace.name));
    expect(cert, 'the HTML-like title').toContain(flat(hostile.title));
    const all = flat(hostile.signed.pages.join(' '));
    expect(all, 'the HTML-like field value').toContain(flat('<img src=x onerror=alert(1)> Featherstonehaugh Holdings & Sons "Ltd"'));
    expect(all, 'the HTML-like typed signature').toContain(flat('Grace <b>Hopper</b>'));
  });

  it('regression: nothing hostile is drawn past the side margins of the shown PDF (before the certificate)', () => {
    expect(outside(hostile.shown, 56)).toEqual([]);
  });

  it('regression: nothing hostile is drawn past the side margins of the signed PDF, its certificate included', () => {
    expect(outside(hostile.signed, 56)).toEqual([]);
  });

  it('regression: the long name and email stay inside their column of the recipients table', () => {
    const first = flat(hostile.hubert.name) + flat(hostile.email);
    const start = hostile.signed.pages.findIndex((p) => p.includes('Signing certificate'));
    const inColumn = hostile.signed.laid
      .slice(start)
      .flatMap((p) => p.runs)
      .filter((r) => r.x < 144 && flat(r.str).length >= 4 && first.includes(flat(r.str)));
    expect(inColumn.length, 'guard: the name and email are in the recipients column').toBeGreaterThan(0);
    expect(inColumn.filter((r) => r.x + r.w > 56 + 5 + 223.3 + 1).map((r) => `"${r.str.slice(0, 30)}" ends at ${(r.x + r.w).toFixed(1)}`)).toEqual([]);
  });

  it('regression: a typed signature 181 characters long, one word of it 167, wraps inside its 220 point box', () => {
    const word = 'Wolfeschlegelsteinhausenbergerdorff';
    const runs = hostile.signed.laid.flatMap((p) => p.runs).filter((r) => /dancing/i.test(r.font) && r.size >= 10 && (r.str.includes('Hubert') || flat(hostile.hubert.name).includes(flat(r.str))));
    expect(runs.length, 'the typed signature').toBeGreaterThan(0);
    expect(runs.filter((r) => r.x + r.w > 56 + 220 + 1).map((r) => `${r.str.slice(0, 20)} ${(r.x + r.w).toFixed(1)}`)).toEqual([]);
    expect(flat(runs.map((r) => r.str).join('')), 'all of it').toContain(word);
  });

  it("regression: a Hebrew signer leaves the text around her whole: her email, her IP address, the SHA-256 and the other signers' names", () => {
    const cert = certificateOf(hostile.signed).join(' ');
    expect(cert).toContain(hostile.noa.email);
    expect(cert).toContain('IP address 192.0.2.20');
    expect(cert).toContain(hostile.doc.shownSha256 ?? 'none');
    expect(flat(cert)).toContain(flat(hostile.grace.name));
    expect(cert).toContain('Safari 18 on iOS 18.1 · Tel Aviv, Tel Aviv, IL');
  });

  it("regression: a Hebrew signer's name prints in the certificate, and her typed name in the document", () => {
    const cert = flat(certificateOf(hostile.signed).join(' '));
    expect(cert, 'the certificate').toContain(flat(hostile.noa.name));
    expect(flat(hostile.signed.pages.join(' ')), 'her typed signature').toContain(flat('נועה כהן'));
    expect(hostile.signed.pages.join(' ').includes('Õ'), 'no stray letters').toBe(false);
  });

  it("regression: the device in short keeps the user agent's browser, the place, the address hash and the IP address when the agent is 470 characters", () => {
    const cert = certificateOf(hostile.signed).join(' ');
    expect(cert).toContain(`Chrome 131 on Android 14 · Manchester, England, GB · address hash ${hashOf(hostile.graceAddress)} · IP address ${hostile.graceAddress}`);
    expect(flat(cert).includes(flat(LONG_AGENT.slice(0, 120))), 'no raw agent').toBe(false);
    const full = hostile.owners.history.find((e) => e.action === 'signed' && e.contactId === hostile.grace.id);
    expect(full?.device ?? '').toContain(LONG_AGENT);
  });

  it("regression: a user agent of 470 characters keeps the place and the address hash in the certificate's device", () => {
    const cert = certificateOf(hostile.signed).join(' ');
    expect(cert).toContain(`Manchester, England, GB · address hash ${hashOf(hostile.graceAddress)}`);
  });
});

describe('documents that keep their own layout', () => {
  it("regression: a prose template with its own header and footer shows its own on every page, once, and no title header of ours", () => {
    if ('refused' in framed) throw new Error(`its template was refused: ${framed.refused}`);
    const f = framed;
    for (const pdf of [f.shown, f.signed]) {
      const n = pdf.pages.length;
      expect(n).toBeGreaterThan(1);
      expect(pdf.pages.map(pageMarks)).toEqual(pdf.pages.map((_, i) => [`Page ${i + 1} of ${n}`]));
      expect(pdf.pages.map((p) => p.includes('Harbour Roofing Ltd, 12 Quay Street'))).toEqual(pdf.pages.map(() => true));
      const body = certificateOf(pdf).length === 0 ? pdf.pages : pdf.pages.slice(0, pdf.pages.length - certificateOf(pdf).length);
      expect(body.map((p) => p.includes(f.title)), 'the title is not printed as a header').toEqual(body.map(() => false));
    }
  });

  it("regression: a template written in blocks keeps its old layout: 40 point margins and no 'Page x of y' of ours", () => {
    if ('refused' in block) throw new Error(`its template was refused: ${block.refused}`);
    const b = block;
    for (const pdf of [b.shown, b.signed]) {
      expect(pdf.pages.flatMap(pageMarks), 'no page numbers').toEqual([]);
      const lefts = pdf.laid.flatMap((p) => p.runs.map((r) => r.x));
      expect(Math.min(...lefts), 'the left margin').toBeCloseTo(40, 0);
      expect(outside(pdf, 40)).toEqual([]);
    }
    expect(certificateOf(b.signed).length, 'the certificate still ends it').toBeGreaterThan(0);
    expect(certificateOf(b.signed).join(' ')).toContain(b.doc.shownSha256 ?? 'none');
  });

  it("regression: an invoice keeps its shape: its own header and footer, one 'Page n of N' per page from its own footer, its page count as the tool says, 40 point margins, the same bytes twice", () => {
    const pdf = invoice.pdf;
    const n = pdf.pages.length;
    expect(n, 'sixty lines run onto a second page').toBeGreaterThan(1);
    expect(invoice.pages).toBe(n);
    expect(pdf.pages.map(pageMarks)).toEqual(pdf.pages.map((_, i) => [`Page ${i + 1} of ${n}`]));
    const lefts = pdf.laid.flatMap((p) => p.runs.map((r) => r.x));
    expect(Math.min(...lefts), 'the left margin').toBeCloseTo(40, 0);
    expect(outside(pdf, 40)).toEqual([]);
    expect(certificateOf(pdf)).toEqual([]);
    expect(pdf.pages.join(' ')).toContain('Site visit 60, roof inspection and report');
    expect(invoice.again.sha256).toBe(pdf.sha256);
  });
});

describe('the frozen bytes', () => {
  it("regression: a completed document's PDF has the same SHA-256 on every download: after a view, three days on, again, equal to the document's sha256", () => {
    const shas = [agreement.signed.sha256, again.afterView.sha256, again.afterDays.sha256, again.byOwnerAgain.sha256];
    expect(shas).toEqual(shas.map(() => agreement.doc.sha256));
    expect(again.afterDays.base64 === agreement.signed.base64).toBe(true);
  });
});
