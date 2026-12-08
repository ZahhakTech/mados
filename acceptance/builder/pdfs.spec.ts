// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import {
  BIRCH_ADMIN, MISSING, ada, call, cast, field, forbidden, mentions, northwind, refused, rest, sameRefusal, shaped, withRole,
} from '../_support/crm.ts';
import { png, upload } from '../media/helpers.ts';
import {
  B, c, has, invoiceLayout, lines, occurrences, privateListener, readPdf, renderPdf, save, totals, welcome,
} from './helpers.ts';

const FIELD_TOOLS = ['contacts.create', 'custom-fields.create', 'custom-fields.list'];

export const uses: BindingFile['uses'] = {
  'builder.pdf.render.ac2': [...FIELD_TOOLS, 'companies.create', 'companies.list', 'companies.delete'],
  'builder.pdf.render.ac3': FIELD_TOOLS,
  'builder.pdf.render.ac4': ['media.files.upload'],
  'builder.pdf.render.ac8': ['contacts.create'],
};

const FORTY = { lines: lines(40, 41), totals: totals(80) };

export default {
  'builder.pdf.render.ac1': async ({ h, expect }) => {
    const layout = await invoiceLayout(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const out = await renderPdf(h, expect, layout, { data: FORTY }, d);
      const pdf = await readPdf(expect, out.pdfBase64, `'Invoice layout' over ${d.surface}`);
      const pages = pdf.text.length;
      expect.ok(pages > 1, `forty lines run onto more than one page (${pages})`);
      expect.equal(out.pages, pages, 'the render counts the pages the PDF has');
      pdf.text.forEach((text, i) => {
        expect.ok(has(text, 'Acme invoice'), `page ${i + 1} shows the header`);
        expect.ok(has(text, `Page ${i + 1} of ${pages}`), `page ${i + 1} shows its page number`);
      });
      const all = pdf.text.join(' ');
      for (let n = 1; n <= 40; n++) expect.equal(occurrences(all, `Item ${String(n).padStart(2, '0')}`), 1, `line ${n} shows once`);
      expect.ok(has(all, '41.00') && has(all, '8.00'), 'the first line and the tax show');
      expect.equal(occurrences(all, '88.00'), 1, 'the total 88.00 shows once');
      expect.ok(has(pdf.text.at(-1) ?? '', '88.00'), 'at the end');
    }
  },
  'builder.pdf.render.ac2': async ({ h, expect }) => {
    await field(h, expect, 'Has pets');
    await field(h, expect, 'Preferred day');
    const a = await ada(h, expect, { fields: { 'has-pets': true, 'preferred-day': 'Tuesday' } });
    const company = await northwind(h, expect);
    const made = await save(h, expect, 'print', 'Pet form', [
      c('heading', { text: 'About you' }),
      c('field', { path: 'contact.has-pets' }),
      c('field', { path: 'contact.preferred-day' }),
      c('field', { path: 'company.name' }),
    ]);
    const out = await renderPdf(h, expect, made, { records: { contact: a.id, company: company.id } });
    const text = (await readPdf(expect, out.pdfBase64, "Ada's fields")).text.join(' ');
    expect.ok(has(text, 'Has pets') && has(text, 'Yes'), `'Has pets' shows with 'Yes': ${text}`);
    expect.ok(has(text, 'Preferred day') && has(text, 'Tuesday'), `'Preferred day' shows with 'Tuesday': ${text}`);
    expect.ok(has(text, 'Northwind'), "the Company's name shows");
    expect.ok(!has(text, 'has-pets') && !has(text, 'preferred-day') && !has(text, 'true'), 'never a field key or a raw value');
  },
  'builder.pdf.render.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 4321 } });
    const made = await save(h, expect, 'print', 'Budget sheet', [c('heading', { text: 'Budget sheet' }), c('field', { path: 'contact.budget' }), c('text', { text: 'Spend: {{contact.budget|not shown}}' })]);
    await withRole(h, 'Sam', lacking('builder', [], { hiddenFields: ['budget'] }), async () => {
      const out = await renderPdf(h, expect, made, { records: { contact: a.id } });
      const text = (await readPdf(expect, out.pdfBase64, "Ada's hidden Budget")).text.join(' ');
      expect.ok(has(text, 'Budget sheet'), 'the document renders');
      expect.ok(!has(text, '4321') && !has(text, '4,321'), `the PDF never shows 4321: ${text}`);
    });
  },
  'builder.pdf.render.ac4': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Sam'), 'invoice-logo.png', png(40, 20));
    const listener = await privateListener();
    try {
      const made = await save(h, expect, 'print', 'Logo sheet', [
        c('image', { src: logo.publicUrl, alt: 'Acme logo' }),
        c('image', { src: listener.url, alt: 'Inside image' }),
        c('text', { text: 'Two images' }),
      ]);
      const out = await renderPdf(h, expect, made);
      const pdf = await readPdf(expect, out.pdfBase64, 'the two images');
      expect.ok(has(pdf.text.join(' '), 'Two images'), 'the document renders');
      expect.equal(pdf.images.reduce((sum, n) => sum + n, 0), 1, 'the media library image is in the PDF, and only it');
      expect.equal(listener.hits(), 0, 'the private address is never asked for anything');
      expect.ok(out.warnings.some((w) => w.message.includes('127.0.0.1') || (w.path ?? '').includes('body.1')), `a warning names the image left out, got ${JSON.stringify(out.warnings)}`);
    } finally {
      await listener.close();
    }
  },
  'builder.pdf.render.ac5': async ({ h, expect }) => {
    const breaks = Array.from({ length: 600 }, (_, i) => [c('text', { text: `Sheet ${i + 1}` }), c('page-break')]).flat();
    const big = await save(h, expect, 'print', 'Too long', breaks);
    const message = refused(expect, await call(rest(h, 'Sam'), B.PdfRender, { projectId: big.id }), 'invalid_input', 'rendering 601 pages');
    mentions(expect, message, [`${B.PDF_MAX_PAGES} pages`], 'the refusal names the limit');
    const layout = await invoiceLayout(h, expect);
    const out = await renderPdf(h, expect, layout, { data: FORTY });
    const pdf = await readPdf(expect, out.pdfBase64, "'Invoice layout' after the refusal");
    expect.ok(pdf.text.length > 1 && has(pdf.text.join(' '), '88.00'), "'Invoice layout' renders as before");
  },
  'builder.pdf.render.ac6': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), B.PdfRender, { projectId: made.id }), 'invalid_input', "rendering 'Welcome' as a PDF", 'projectId');
    mentions(expect, message, ['print'], 'it says it is not a print document');
  },
  'builder.pdf.render.ac7': async ({ h, expect }) => {
    const layout = await invoiceLayout(h, expect);
    await withRole(h, 'Kim', lacking('builder', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, B.PdfRender, { projectId: layout.id }), `rendering 'Invoice layout' over ${d.surface}`);
    });
  },
  'builder.pdf.render.ac8': async ({ h, expect }) => {
    const layout = await invoiceLayout(h, expect);
    const z = await cast(h, expect, 'Zygmunt');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, B.PdfRender, { projectId: layout.id }), await call(birch, B.PdfRender, { projectId: MISSING }), "the Admin of Birch rendering Acme's 'Invoice layout'");
    const sam = rest(h, 'Sam');
    sameRefusal(
      expect,
      await call(sam, B.PdfRender, { projectId: layout.id, records: { contact: z.id } }),
      await call(sam, B.PdfRender, { projectId: layout.id, records: { contact: MISSING } }),
      "the User rendering 'Invoice layout' for Birch's Zygmunt",
    );
  },
  'builder.pdf.render.ac9': async ({ h, expect }) => {
    const layout = await invoiceLayout(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const outcome = await call(assistant, B.PdfRender, { projectId: layout.id, data: { lines: lines(3, 5), totals: totals(7) } }, { operationId: randomUUID() });
    const out = shaped(expect, B.PdfRender, outcome, "the assistant rendering 'Invoice layout'");
    const pdf = await readPdf(expect, out.pdfBase64, 'three lines');
    expect.equal([out.pages, pdf.text.length], [1, 1], 'one page');
    const text = pdf.text.join(' ');
    for (const name of ['Item 01', 'Item 02', 'Item 03']) expect.ok(has(text, name), `${name} shows`);
    expect.ok(has(text, '7.70'), 'the total 7.70 shows');
  },
} satisfies Bindings;
