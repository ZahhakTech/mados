// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { SAM, bootMarketing, ok, rest, word } from './attack-email-marketing.ts';
import { broken, shapeOf } from './attack-email-render.ts';

type Block = { type: string; props?: Record<string, unknown>; children?: Block[] };

const heading: Block = { type: 'heading', props: { text: 'Dinner under the vines', level: 1 } };
const words: Block = { type: 'text', props: { text: 'Join us on the terrace for five courses and the first pressing of the year.' } };
const image: Block = { type: 'image', props: { src: 'https://acme.example/images/terrace-at-dusk.jpg', alt: 'Our terrace at dusk', width: 560, href: 'https://acme.example/terrace' } };
const button: Block = { type: 'button', props: { text: 'Book a table', href: 'https://acme.example/book-a-table' } };
const footer: Block = { type: 'footer', props: { text: 'Acme Bistro, 1 Harbor Street, Washington' } };
const social: Block = {
  type: 'social',
  props: {
    links: [
      { network: 'facebook', url: 'https://www.facebook.com/acmebistro', label: 'Facebook' },
      { network: 'instagram', url: 'https://www.instagram.com/acmebistro', label: 'Instagram' },
    ],
  },
};

const SAMPLES: Record<string, Block[]> = {
  heading: [heading],
  text: [words],
  image: [image],
  button: [button],
  divider: [{ type: 'divider', props: {} }],
  spacer: [words, { type: 'spacer', props: { height: 24 } }, words],
  social: [social],
  footer: [footer],
  html: [{ type: 'html', props: { html: '<p>Open <strong>every day</strong> from noon. <a href="https://acme.example/hours">Our hours</a></p><ul><li>Lunch</li><li>Dinner</li></ul>' } }],
  section: [{ type: 'section', props: { background: '#f5f0e6' }, children: [heading, words] }],
  columns: [{ type: 'columns', props: {}, children: [{ type: 'column', props: {}, children: [image] }, { type: 'column', props: {}, children: [words, button] }] }],
};
const WITHIN: Record<string, string> = { column: 'columns' };
const NEWSLETTER: Block[] = [heading, image, words, button, { type: 'divider', props: {} }, ...(SAMPLES['columns'] ?? []), ...(SAMPLES['section'] ?? []), social, footer];
const STARTERS = ['receipt-email', 'notification-email'];

const SHAPES: Record<string, string> = {
  heading: '[table=600 td] table tr td [table td=600] column table tr td h1 [/td /table] [/td /table]',
  text: '[table=600 td] table tr td [table td=600] column table tr td [/td /table] [/td /table]',
  image: '[table=600 td] table tr td [table td=600] column table tr td table tr td a img [/td /table] [/td /table]',
  button: '[table=600 td] table tr td [table td=600] column table tr td table tr td* a [/td /table] [/td /table]',
  divider: '[table=600 td] table tr td [table td=600] column table tr td p [table=552 td /td /table] [/td /table] [/td /table]',
  spacer: '[table=600 td] table tr td [table td=600] column table tr td tr td tr td [/td /table] [/td /table]',
  social: '[table=600 td] table tr td [table td=600] column table tr td [table td] table tr td table tr td a img td a [/td td] table tr td table tr td a img td a [/td /table] [/td /table] [/td /table]',
  footer: '[table=600 td] table tr td [table td=600] column table tr td [/td /table] [/td /table]',
  html: '[table=600 td] table tr td [table td=600] column table tr td p a ul li li [/td /table] [/td /table]',
  section: '[table=600 td] table tr td [table td=600] column table tr td h1 tr td [/td /table] [/td /table]',
  columns: '[table=600 td] table tr td [table td=300] column table tr td table tr td a img [/td td=300] column table tr td tr td table tr td* a [/td /table] [/td /table]',
  block: '[table=600 td] table tr td [table td=600] column table tr td tr td [table td] table tr td table tr td a img td a [/td td] table tr td table tr td a img td a [/td /table] tr td [/td /table] [/td /table]',
  newsletter: '[table=600 td] table tr td [table td=600] column table tr td h1 tr td table tr td a img tr td tr td table tr td* a tr td p [table=552 td /td /table] [/td /table] [/td /table table=600 td] table tr td [table td=300] column table tr td table tr td a img [/td td=300] column table tr td tr td table tr td* a [/td /table] [/td /table table=600 td] table tr td [table td=600] column table tr td h1 tr td [/td /table] [/td /table table=600 td] table tr td [table td=600] column table tr td [table td] table tr td table tr td a img td a [/td td] table tr td table tr td a img td a [/td /table] tr td [/td /table] [/td /table]',
  'newsletter on a phone, dark': '[table=600 td] table tr td [table td=600] column table tr td h1 tr td table tr td a img tr td tr td table tr td* a tr td p [table=552 td /td /table] [/td /table] [/td /table table=600 td] table tr td [table td=300] column table tr td table tr td a img [/td td=300] column table tr td tr td table tr td* a [/td /table] [/td /table table=600 td] table tr td [table td=600] column table tr td h1 tr td [/td /table] [/td /table table=600 td] table tr td [table td=600] column table tr td [table td] table tr td table tr td a img td a [/td td] table tr td table tr td a img td a [/td /table] tr td [/td /table] [/td /table]',
  'starter receipt-email': '[table=600 td] table tr td [table td=600] column table tr td h1 tr td tr td table tr td* a tr td [/td /table] [/td /table]',
  'starter notification-email': '[table=600 td] table tr td [table td=600] column table tr td h1 tr td tr td table tr td* a tr td [/td /table] [/td /table]',
};

interface Seen {
  shape: string;
  broken: string[];
  text: string;
  html: string;
}
let h: Harness;
const seen = new Map<string, Seen>();
const added = { broken: {} as Record<string, string[]>, unrendered: {} as Record<string, string> };

interface Listed {
  type: string;
  children: boolean;
  props: { name: string; type: string; choices?: string[]; fields?: { name: string; type: string }[] }[];
}
function filled(c: Listed): Block {
  const value = (type: string): unknown => (type === 'url' ? 'https://acme.example/book-a-table' : type === 'image' ? 'https://acme.example/images/terrace-at-dusk.jpg' : type === 'number' ? 24 : type === 'html' ? '<p>Open every day from noon.</p>' : 'Dinner under the vines');
  const props: Record<string, unknown> = {};
  for (const p of c.props) {
    if (['colour', 'font', 'boolean', 'merge-path'].includes(p.type)) continue;
    if (p.type === 'choice') props[p.name] = p.choices?.[0];
    else if (p.type === 'list') props[p.name] = [Object.fromEntries((p.fields ?? []).map((f) => [f.name, value(f.type)]))];
    else props[p.name] = value(p.type);
  }
  return c.children ? { type: c.type, props, children: [words] } : { type: c.type, props };
}
const custom = { imagesSized: true, flagged: false, bare: { broken: [] as string[], flagged: false } };

async function rendered(name: string, document: Block[], view: Record<string, unknown> = {}): Promise<Seen & { checks: { passed: boolean }[] }> {
  const made = ok<{ id: string; checks?: { passed: boolean }[] }>(await rest(h, SAM).call('email-templates.create', { name: `${name} ${word()}`, subject: 'Dinner under the vines', document }), `the template ${name}`);
  const out = ok<{ html: string; text: string }>(await rest(h, SAM).call('email-templates.render', { id: made.id, ...view }), `rendering ${name}`);
  return { shape: shapeOf(out.html), broken: broken(out.html, out.text), text: out.text, html: out.html, checks: made.checks ?? [] };
}

beforeAll(async () => {
  h = await bootMarketing();
  const blocks = ok<{ components: Listed[] }>(await rest(h, SAM).call('builder.components.list', { kind: 'email' }), 'listing the email-safe blocks').components;
  const starters = ok<{ starters: { id: string; name: string; document: { body: Block[] } }[] }>(await rest(h, SAM).call('builder.starters.list', { kind: 'email' }), 'listing the email starters').starters;
  for (const [type, document] of Object.entries(SAMPLES)) seen.set(type, await rendered(`${type} block`, document));
  const saved = ok<{ id: string }>(await rest(h, SAM).call('email-blocks.create', { name: `Bistro footer ${word()}`, document: [social, footer] }), 'saving a global block');
  seen.set('block', await rendered('Saved footer block', [words, { type: 'block', props: { blockId: saved.id } }]));
  seen.set('newsletter', await rendered('Harvest newsletter', NEWSLETTER));
  seen.set('newsletter on a phone, dark', await rendered('Harvest newsletter', NEWSLETTER, { device: 'mobile', mode: 'dark' }));
  for (const s of starters) seen.set(`starter ${s.id}`, await rendered(s.name, s.document.body));
  for (const s of starters) if (!STARTERS.includes(s.id)) added.broken[`starter ${s.id}`] = seen.get(`starter ${s.id}`)?.broken ?? [];
  for (const c of blocks) {
    if (c.type in SAMPLES || c.type in WITHIN) continue;
    const document = [words, filled(c), words];
    const tried = await rest(h, SAM).call('email-templates.create', { name: `${c.type} block ${word()}`, subject: 'Dinner under the vines', document });
    if (!tried.ok && tried.error.code === 'invalid_input') added.unrendered[c.type] = tried.error.message;
    else added.broken[c.type] = (await rendered(`${c.type} block`, document)).broken;
  }
  if (Object.keys(added.unrendered).length > 0) console.warn(`attack-email-render: listed blocks with no sample here, not rendered: ${JSON.stringify(added.unrendered)}`);

  const inHtml = await rendered('Menu photo in custom HTML', [{ type: 'html', props: { html: '<p>Tonight’s menu</p><img src="https://acme.example/images/menu-board.jpg">' } }]);
  custom.imagesSized = !inHtml.broken.includes('imagesSized');
  custom.flagged = inHtml.checks.some((c) => !c.passed);
  const bare = await rendered('Menu photo without alt text', [{ type: 'image', props: { src: 'https://acme.example/images/menu-board.jpg' } }, words]);
  custom.bare = { broken: bare.broken, flagged: bare.checks.some((c) => !c.passed) };
}, 15 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('what the product lists beyond the shapes kept here', () => {
  it('regression: a block or email starter listed since breaks no rule of classic Outlook, Gmail or Apple Mail when rendered with its props filled', () => {
    expect(Object.fromEntries(Object.entries(added.broken).filter(([, rules]) => rules.length > 0))).toEqual({});
  });
});

describe('each render keeps its shape and breaks no rule of classic Outlook, Gmail or Apple Mail', () => {
  for (const name of [...Object.keys(SAMPLES), 'block', 'newsletter', 'newsletter on a phone, dark', ...STARTERS.map((id) => `starter ${id}`)]) {
    it(`regression: ${name}`, () => {
      const one = seen.get(name);
      expect({ broken: one?.broken, shape: one?.shape, plainText: (one?.text ?? '') !== '' }).toEqual({ broken: [], shape: SHAPES[name], plainText: true });
    });
  }

  it('regression: the plain-text part carries the words, the image as its alt text and each link as its address', () => {
    const text = seen.get('newsletter')?.text ?? '';
    expect(['Dinner under the vines', '[Our terrace at dusk] https://acme.example/terrace', 'Book a table: https://acme.example/book-a-table', 'Facebook: https://www.facebook.com/acmebistro', 'Acme Bistro, 1 Harbor Street, Washington'].filter((part) => !text.includes(part))).toEqual([]);
  });

  it('regression: an image block left without alt text or width still goes out with both attributes, and the mail-app checks say what is missing', () => {
    expect(custom.bare).toEqual({ broken: [], flagged: true });
  });

  it('regression: an image written in a custom HTML block goes out with no width and no alt, and no mail-app check says so', () => {
    expect(custom.imagesSized || custom.flagged).toBe(true);
  });
});

const ownWidths: Block[] = [{ type: 'columns', props: {}, children: [{ type: 'column', props: { width: 25 }, children: [image] }, { type: 'column', props: { width: 75 }, children: [words, button] }] }];
const WITH_PROPS: Record<string, { document: Block[]; shape: string }> = {
  'a text with its own space': { document: [{ type: 'text', props: { ...words.props, padding: 20 } }], shape: SHAPES['text'] ?? '' },
  'a heading kept to desktops': { document: [{ type: 'heading', props: { ...heading.props, show: 'desktop' } }], shape: SHAPES['heading'] ?? '' },
  'a text kept to phones': { document: [{ type: 'text', props: { ...words.props, show: 'phone' } }], shape: SHAPES['text'] ?? '' },
  'a button kept to phones, with its own space': { document: [{ type: 'button', props: { ...button.props, show: 'phone', padding: 4 } }], shape: SHAPES['button'] ?? '' },
  'an image kept to desktops, with no space': { document: [{ type: 'image', props: { ...image.props, show: 'desktop', padding: 0 } }], shape: SHAPES['image'] ?? '' },
  'a section with its own space, kept to phones': { document: [{ type: 'section', props: { background: '#f5f0e6', padding: 32, show: 'phone' }, children: [heading, words] }], shape: SHAPES['section'] ?? '' },
  'a text with bold and italic': { document: [{ type: 'text', props: { marks: true, text: 'Join us on the **terrace** for *five* courses.' } }], shape: SHAPES['text'] ?? '' },
  'a footer with bold': { document: [{ type: 'footer', props: { marks: true, text: '**Acme Bistro**, 1 Harbor Street, Washington' } }], shape: SHAPES['footer'] ?? '' },
  'a text with a link and a list': {
    document: [{ type: 'text', props: { marks: true, text: 'See [our hours](https://acme.example/hours).\n- Lunch\n- Dinner' } }],
    shape: '[table=600 td] table tr td [table td=600] column table tr td a ul li li [/td /table] [/td /table]',
  },
  'columns of 25 and 75': {
    document: ownWidths,
    shape: '[table=600 td] table tr td [table td=150] column table tr td table tr td a img [/td td=450] column table tr td tr td table tr td* a [/td /table] [/td /table]',
  },
};

describe("the builder's props keep the shapes and the rules", () => {
  const withProps = new Map<string, Seen>();
  beforeAll(async () => {
    for (const [name, sample] of Object.entries(WITH_PROPS)) withProps.set(name, await rendered(name, sample.document));
  }, 10 * 60_000);
  for (const [name, sample] of Object.entries(WITH_PROPS)) {
    it(`regression: ${name}`, () => {
      const one = withProps.get(name);
      expect({ broken: one?.broken, shape: one?.shape, plainText: (one?.text ?? '') !== '' }).toEqual({ broken: [], shape: sample.shape, plainText: true });
    });
  }
});

describe('each rule names the fault it is for, on the newsletter with one thing changed', () => {
  const faults: [string, string, (html: string) => string][] = [
    ['layoutTables', 'a layout table without its presentation role', (x) => x.replace('role="presentation"', '')],
    ['noCssOutlookDrops', 'a block laid out with flex', (x) => x.replace(/(<body[\s\S]*?<div[^>]*style=")/, '$1display:flex;')],
    ['imagesSized', 'an image without its width', (x) => x.replace(/(<img[^>]*?)\swidth="\d+"/, '$1')],
    ['buttonCells', "a button's cell without the padding classic Outlook reads", (x) => x.replaceAll('mso-padding-alt', 'padding-alt')],
    ['inlineTextStyles', 'words with no size on any element around them', (x) => x.replace(/(<body[\s\S]*)/, (body) => body.replace(/font-size:\s*[1-9]\d*px/g, 'font-size:0px'))],
    ['outlookFixedWidth', "classic Outlook's fixed-width table gone", (x) => x.replaceAll('<!--[if mso | IE]><table', '<!--[if mso | IE]><div')],
    ['darkMode', 'the colour-scheme declaration gone', (x) => x.replace('<meta name="color-scheme" content="light dark">', '')],
    ['noScriptsOrSheets', 'a script', (x) => x.replace('</body>', '<script src="https://acme.example/track.js"></script></body>')],
  ];
  for (const [rule, what, change] of faults) {
    it(`regression: ${what} breaks ${rule} and nothing else`, () => {
      const html = seen.get('newsletter')?.html ?? '';
      expect({ changed: change(html) !== html, broken: broken(change(html), 'Dinner under the vines') }).toEqual({ changed: true, broken: [rule] });
    });
  }
});
