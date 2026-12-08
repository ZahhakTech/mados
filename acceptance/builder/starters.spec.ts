// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import { call, done, forbidden, fresh, mentions, refused, rest, withRole } from '../_support/crm.ts';
import { B, bodyOf, doc, has, headingOf, named, readPdf, renderPdf, usd, type Component, type Project } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'builder.starter.use.ac2': ['builder.pdfs.render'],
  'builder.starter.use.ac6': ['builder.projects.update', 'builder.projects.get'],
};

const PRINT = ['invoice', 'estimate', 'receipt'] as const;
const EMAIL = ['receipt-email', 'notification-email'] as const;

async function starters(h: Harness, expect: Expect) {
  return (await done(expect, rest(h, 'Sam'), B.StartersList, {}, 'listing the ready layouts')).starters;
}

async function fromStarter(h: Harness, expect: Expect, kind: B.Kind, starter: string): Promise<Project> {
  return done(expect, rest(h, 'Sam'), B.ProjectCreate, { name: fresh(starter), kind, starter }, `starting a project from ${starter}`);
}

function retitled(body: readonly Component[], text: string): Component[] {
  let done = false;
  const walk = (components: readonly Component[]): Component[] =>
    components.map((one) => {
      if (!done && one.type === 'heading') {
        done = true;
        return { ...one, props: { ...one.props, text } };
      }
      return one.children ? { ...one, children: walk(one.children) } : one;
    });
  return walk(body);
}

export default {
  'builder.starter.use.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const list = (await done(expect, d, B.StartersList, {}, `listing the ready layouts over ${d.surface}`)).starters;
      for (const id of PRINT) expect.equal(list.find((s) => s.id === id)?.kind, 'print', `${id} is a print layout`);
      for (const id of EMAIL) expect.equal(list.find((s) => s.id === id)?.kind, 'email', `${id} is an email layout`);
      const emails = (await done(expect, d, B.StartersList, { kind: 'email' }, `listing the email layouts over ${d.surface}`)).starters;
      expect.ok(emails.length > 0 && emails.every((s) => s.kind === 'email'), 'the email filter lists only email layouts');
    }
    for (const id of [...PRINT, ...EMAIL]) {
      const kind = (PRINT as readonly string[]).includes(id) ? 'print' : 'email';
      const made = await fromStarter(h, expect, kind, id);
      expect.equal([made.kind, made.version, made.starter], [kind, 1, id], `the project from ${id} saves at version 1`);
      expect.ok(bodyOf(made).length > 0, `the project from ${id} has its layout`);
    }
  },
  'builder.starter.use.ac2': async ({ h, expect }) => {
    const made = await fromStarter(h, expect, 'print', 'receipt');
    const data = {
      lines: [
        { name: 'Cut and style', quantity: 1, unitPrice: usd(8), amount: usd(8) },
        { name: 'Hair wash', quantity: 1, unitPrice: usd(3), amount: usd(3) },
      ],
      totals: { subtotal: usd(11), taxes: [{ name: 'Sales tax', rate: 13.64, amount: usd(1.5) }], total: usd(12.5) },
    };
    const out = await renderPdf(h, expect, made, { data });
    const text = (await readPdf(expect, out.pdfBase64, 'the receipt')).text.join(' ');
    for (const line of ['Cut and style', 'Hair wash']) expect.ok(has(text, line), `${line} shows`);
    expect.ok(has(text, '12.50'), 'the total 12.50 shows');
  },
  'builder.starter.use.ac3': async ({ h, expect }) => {
    const name = fresh('From a menu');
    const message = refused(expect, await call(rest(h, 'Sam'), B.ProjectCreate, { name, kind: 'print', starter: 'menu' }), 'invalid_input', "starting from 'menu'", 'starter');
    mentions(expect, message, ['menu'], 'the refusal names the layout');
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.starter.use.ac4': async ({ h, expect }) => {
    const name = fresh('Invoice email');
    const message = refused(expect, await call(rest(h, 'Sam'), B.ProjectCreate, { name, kind: 'email', starter: 'invoice' }), 'invalid_input', 'starting an email from the invoice layout', 'starter');
    mentions(expect, message, ['print'], 'it says the invoice layout is for print');
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.starter.use.ac5': async ({ h, expect }) => {
    const name = fresh('Receipt');
    await withRole(h, 'Kim', lacking('builder', ['create']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, B.ProjectCreate, { name, kind: 'print', starter: 'receipt' }), `starting from the receipt over ${d.surface}`);
    });
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is saved');
  },
  'builder.starter.use.ac6': async ({ h, expect }) => {
    const original = (await starters(h, expect)).find((s) => s.id === 'receipt-email');
    if (!original) throw new Error('there is no receipt email layout');
    const copy = await fromStarter(h, expect, 'email', 'receipt-email');
    const heading = headingOf(copy);
    expect.ok(heading !== undefined, 'the receipt email layout has a heading');
    await done(expect, rest(h, 'Sam'), B.ProjectUpdate, { id: copy.id, pages: [{ path: 'index', document: doc('email', retitled(bodyOf(copy), 'Our own thanks')) }] }, 'changing the copy');
    expect.equal(headingOf(await done(expect, rest(h, 'Sam'), B.ProjectGet, { id: copy.id }, 'reading the copy')), 'Our own thanks', 'the copy changed');
    expect.equal((await starters(h, expect)).find((s) => s.id === 'receipt-email'), original, 'the receipt email layout is as it was');
    expect.equal(headingOf(await fromStarter(h, expect, 'email', 'receipt-email')), heading, 'a new project from it has the original heading');
  },
} satisfies Bindings;
