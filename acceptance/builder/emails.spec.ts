// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import {
  BIRCH_ADMIN, MISSING, ada, call, cast, field, forbidden, mentions, refused, rest, sameRefusal, withRole,
} from '../_support/crm.ts';
import { B, BOOK_URL, HOSTILE_HTML, brandPrimary, c, invoiceLayout, renderEmail, save, tagsWith, welcome } from './helpers.ts';

const RECORD_TOOLS = ['contacts.create', 'custom-fields.create', 'custom-fields.list'];

export const uses: BindingFile['uses'] = {
  'builder.email.render.ac1': ['contacts.create'],
  'builder.email.render.ac4': ['brands.theme.get'],
  'builder.email.render.ac5': RECORD_TOOLS,
  'builder.email.render.ac7': ['contacts.create'],
  'builder.email.render.ac10': ['contacts.create'],
};

export default {
  'builder.email.render.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const made = await welcome(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const out = await renderEmail(h, expect, made, { contactId: a.id }, d);
      expect.ok(out.html.includes('Welcome Ada'), `the HTML says 'Welcome Ada' over ${d.surface}`);
      expect.ok(/<table\b[^>]*role=["']presentation["']/i.test(out.html), 'it is laid out in presentation tables');
      const button = tagsWith(out.html, 'a', BOOK_URL);
      expect.ok(button.length > 0, "the button links to 'Book a call'");
      expect.ok(button.every((tag) => /\bstyle=["'][^"']+["']/i.test(tag)), 'the button is styled inline');
      expect.ok(!/<script\b/i.test(out.html), 'no script');
      expect.ok(!/<link\b[^>]*stylesheet/i.test(out.html) && !/@import\b/i.test(out.html), 'no outside style sheet');
      expect.ok(out.text.includes('Welcome Ada') && out.text.includes(BOOK_URL), 'the plain-text part says it, with the link');
      expect.ok(!/<\/?(?:a|p|div|span|table|tr|td|br|img|h[1-6])\b[^>]*>/i.test(out.text), 'the plain-text part holds no markup');
    }
  },
  'builder.email.render.ac2': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    const out = await renderEmail(h, expect, made, { values: { 'contact.first_name': '' } });
    expect.ok(out.html.includes('Welcome there') && out.text.includes('Welcome there'), "it says 'Welcome there'");
  },
  'builder.email.render.ac3': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    const { html } = await renderEmail(h, expect, made);
    const schemes = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]).filter((tag) => /name=["'](?:supported-)?color-schemes?["']/i.test(tag));
    expect.ok(schemes.some((tag) => /content=["'][^"']*light[^"']*dark[^"']*["']/i.test(tag)), `it declares light and dark colour schemes: ${schemes.join(' ')}`);
    expect.ok(/@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(html), 'it has dark-mode rules');
    expect.ok(/@media[^{]*max-width\s*:/i.test(html), 'it adapts its width to phones');
    expect.ok(html.includes('<!--[if mso') || html.includes('<!--[if gte mso'), "it carries classic Outlook's own markup");
  },
  'builder.email.render.ac4': async ({ h, expect }) => {
    const primary = await brandPrimary(h, expect);
    const PROMO = '#0a7f3f';
    expect.ok(primary !== PROMO, "the Brand's main colour differs from the override");
    const plain = await welcome(h, expect);
    const promo = await save(h, expect, 'email', 'Promo', [c('button', { text: 'Book a call', href: BOOK_URL })], { styles: { tokens: { 'colour.primary': PROMO } } });
    const brand = (await renderEmail(h, expect, plain)).html.toLowerCase();
    const own = (await renderEmail(h, expect, promo)).html.toLowerCase();
    expect.ok(brand.includes(primary), "the button in 'Welcome' has the Brand's main colour");
    expect.ok(own.includes(PROMO) && !own.includes(primary), "the button in 'Promo' has #0a7f3f, not the Brand's colour");
  },
  'builder.email.render.ac5': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 4321 } });
    const made = await save(h, expect, 'email', 'Budget note', [c('text', { text: 'We can work with {{contact.budget|your budget}}.' })]);
    await withRole(h, 'Sam', lacking('builder', [], { hiddenFields: ['budget'] }), async () => {
      const out = await renderEmail(h, expect, made, { contactId: a.id });
      expect.ok(out.html.includes('your budget') && out.text.includes('your budget'), "it says 'your budget'");
      expect.ok(!out.html.includes('4321') && !out.text.includes('4321') && !out.html.includes('4,321'), "never Ada's Budget");
    });
  },
  'builder.email.render.ac6': async ({ h, expect }) => {
    const made = await save(h, expect, 'email', 'Promo', [c('heading', { text: 'Spring' }), c('html', { html: HOSTILE_HTML })]);
    const { html } = await renderEmail(h, expect, made);
    expect.ok(html.includes('promo-note') && html.includes('Spring offer') && html.includes('Claim it'), "the custom HTML's text and markup are kept");
    expect.ok(!/<script\b/i.test(html) && !html.includes('document.title'), 'the script is gone');
    expect.ok(!/\bon[a-z]+\s*=/i.test(html), 'the click handler is gone');
    expect.ok(!/javascript:/i.test(html), "the link's script is gone");
  },
  'builder.email.render.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const made = await save(h, expect, 'email', 'Welcome', [c('text', { text: 'Hello {{contact.shoe_size|friend}}' })]);
    const out = await renderEmail(h, expect, made, { contactId: a.id });
    expect.ok(out.html.includes('Hello friend') && out.text.includes('Hello friend'), "it says 'friend'");
    expect.ok(out.warnings.some((w) => w.message.includes('shoe_size') || (w.path ?? '').includes('shoe_size')), `a warning names the unknown field, got ${JSON.stringify(out.warnings)}`);
  },
  'builder.email.render.ac8': async ({ h, expect }) => {
    const layout = await invoiceLayout(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), B.EmailRender, { projectId: layout.id }), 'invalid_input', "rendering 'Invoice layout' as an email", 'projectId');
    mentions(expect, message, ['email'], 'it says it is not an email');
  },
  'builder.email.render.ac9': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    await withRole(h, 'Kim', lacking('builder', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, B.EmailRender, { projectId: made.id }), `rendering 'Welcome' over ${d.surface}`);
    });
  },
  'builder.email.render.ac10': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    const z = await cast(h, expect, 'Zygmunt');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, B.EmailRender, { projectId: made.id }), await call(birch, B.EmailRender, { projectId: MISSING }), "the Admin of Birch rendering Acme's 'Welcome'");
    const sam = rest(h, 'Sam');
    sameRefusal(
      expect,
      await call(sam, B.EmailRender, { projectId: made.id, contactId: z.id }),
      await call(sam, B.EmailRender, { projectId: made.id, contactId: MISSING }),
      "the User rendering 'Welcome' for Birch's Zygmunt",
    );
  },
} satisfies Bindings;
