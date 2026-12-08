// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { BIRCH_ADMIN, MINUTE, SAM, TEN, asLacking, call, connectSite, done, loggedBy, mentions, pass, poll, refused, rest, undoLast } from './helpers.ts';
import { TYPES, Templates, WidgetMake, WidgetRead, WidgetSeen, WidgetSet, anyone, brandHost, widgetToken, type Widget } from './support-b.ts';
import { widgetHandOnlyNotice, widgetPreviewSampleMark } from './screens.ts';

const SITE = ['review-sources.connect'];

export const uses: BindingFile['uses'] = {
  'reputation.widget.design.ac1': SITE,
  'reputation.widget.design.ac2': [...SITE, 'review-widgets.list', 'review-widgets.preview'],
  'reputation.widget.design.ac3': [],
  'reputation.widget.design.ac4': SITE,
  'reputation.widget.design.ac5': [...SITE, 'brands.theme.get'],
  'reputation.widget.design.ac6': [],
  'reputation.widget.design.ac7': [],
  'reputation.widget.design.ac8': [],
  'reputation.widget.design.ac9': [...SITE, 'activity-log.undo'],
  'reputation.widget.design.ac10': [],
  'reputation.widget.design.ac11': SITE,
  'reputation.widget.design.ac12': ['reviews.list'],
  'reputation.widget.design.ac13': ['reviews.list', 'review-sources.list'],
};

async function widgetOf(h: Harness, expect: Expect, name: string, extra: Record<string, unknown> = {}, reviews: { rating: number; body: string; author: string }[] = TEN) {
  const { source } = await connectSite(h, expect, { reviews });
  return done(expect, rest(h, SAM), WidgetMake, { name, sourceIds: [source.id], handReviews: false, ...extra }, `building '${name}'`);
}

const publish = (h: Harness, expect: Expect, w: Widget) => done(expect, rest(h, SAM), WidgetSet, { id: w.id, status: 'published' }, `publishing '${w.name}'`);
const read = (h: Harness, expect: Expect, w: Widget, what = `reading '${w.name}'`) => done(expect, rest(h, SAM), WidgetRead, { id: w.id }, what);
const seen = (h: Harness, expect: Expect, w: Widget) => done(expect, anyone(h), WidgetSeen, { widget: widgetToken(w.url) }, 'a visitor loading the widget');

const originOf = (url: string): string => new URL(url).origin;

function scriptSrc(code: string): string {
  const m = /<script[^>]*\ssrc="([^"]+)"/.exec(code);
  if (!m?.[1]) throw new Error(`no script src in ${code}`);
  return m[1];
}

const STARS = /AggregateRating|application\/ld\+json|itemprop=|itemtype=|ratingValue|schema\.org/i;

async function darkGrid(page: BrowserPage): Promise<void> {
  const devtools = await page.context().newCDPSession(page);
  try {
    await poll(async () => {
      const { documents, strings } = await devtools.send('DOMSnapshot.captureSnapshot', { computedStyles: ['background-color', 'display'] });
      const frame = documents.find(doc => strings[doc.documentURL]?.includes('/_ps/review-preview'));
      if (!frame) return null;
      const { nodes: { nodeName = [], parentIndex = [] }, layout } = frame;
      const cards = layout.nodeIndex.flatMap((node, i) => strings[nodeName[node]!] === 'ARTICLE' ? [i] : []);
      if (cards.length < 2) return null;
      const first = cards[0]!;
      const box = layout.bounds[first]!;
      const alongside = cards.slice(1).some(i => {
        const next = layout.bounds[i]!;
        return next[1] === box[1] && next[0]! >= box[0]! + box[2]! && next[2]! > 0;
      });
      const parent = parentIndex[layout.nodeIndex[first]!]!;
      const grid = layout.nodeIndex.indexOf(parent);
      if (!alongside || strings[layout.styles[grid]?.[1] ?? -1] !== 'grid') return null;
      for (let node = parent; node >= 0; node = parentIndex[node] ?? -1) {
        const background = strings[layout.styles[layout.nodeIndex.indexOf(node)]?.[0] ?? -1];
        const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(background ?? '');
        if (rgb && Math.max(...rgb.slice(1).map(Number)) < 80) return true;
      }
      return null;
    }, 'visible review cards side by side on the dark preview background', 20_000);
  } finally {
    await devtools.detach();
  }
}

export default {
  'reputation.widget.design.ac1': async ({ h, expect }) => {
    const { templates } = await done(expect, rest(h, SAM), Templates, {}, 'listing the templates');
    const first = templates[0];
    if (!first) throw new Error('there are no templates');
    const made = await widgetOf(h, expect, 'Home page reviews', { template: first.id, layout: 'carousel' });
    expect.equal(made.layout, 'carousel', 'the widget is a carousel');
    expect.equal(made.design, first.design, `it keeps the template's design (${first.name})`);
    const live = await publish(h, expect, made);
    expect.equal(live.design, first.design, 'and still after publishing');
    const shown = await seen(h, expect, live);
    expect.equal(shown.layout, 'carousel', 'a visitor sees a carousel');
    expect.equal(shown.reviews.map((r) => r.body).sort(), TEN.map((r) => r.body).sort(), 'of the reviews');
    await loggedBy(h, expect, made.id, SAM, 'building the widget');
  },

  'reputation.widget.design.ac2': async ({ h, expect }) => {
    const made = await widgetOf(h, expect, 'Sam’s unsaved design', { layout: 'list', design: { theme: 'light' } });
    const before = await read(h, expect, made);
    expect.equal([before.layout, before.design.theme], ['list', 'light'], 'Sam starts with a saved light list');
    const browser = await h.browser();
    const page = await browser.page({ as: SAM, subAccount: 'Acme' });
    try {
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.goto(browser.path('Acme', 'reputation/widgets'));
      await page.getByRole('button', { name: made.name, exact: true }).click();
      await page.getByTestId('widget-edit').click();
      await page.getByTestId('widget-type-grid').click();
      await page.getByTestId('widget-tab-style').click();
      await page.getByTestId('widget-theme-dark').check();
      await darkGrid(page);
      expect.equal(await read(h, expect, made), before, 'previewing a dark grid leaves the saved widget unchanged');
    } finally {
      await page.context().close();
    }
  },

  'reputation.widget.design.ac3': async ({ h, expect }) => {
    const one = await done(expect, rest(h, SAM), WidgetMake, { name: 'Footer reviews' }, 'building the first widget');
    const two = await done(expect, rest(h, SAM), WidgetMake, { name: 'Side reviews' }, 'building the second widget');
    await done(expect, rest(h, SAM), WidgetSet, { id: one.id, isDefault: true }, 'the first being the default');
    await done(expect, rest(h, SAM), WidgetSet, { id: two.id, isDefault: true }, 'Sam making the second the default');
    const [a, b] = [await read(h, expect, one), await read(h, expect, two)];
    expect.equal([a.isDefault, b.isDefault], [false, true], 'only the second is the default');
  },

  'reputation.widget.design.ac4': async ({ h, expect }) => {
    const reviews = [
      { rating: 5, body: 'Lovely, careful work.', author: 'Ida' },
      { rating: 4, body: '', author: 'Jon' },
      { rating: 2, body: '', author: 'Kai' },
      { rating: 3, body: 'Fine, a bit slow.', author: 'Liv' },
    ];
    const made = await widgetOf(h, expect, 'Reviews with words', { design: { excludeEmpty: true } }, reviews);
    const shown = await seen(h, expect, await publish(h, expect, made));
    expect.equal(shown.reviews.map((r) => r.author).sort(), ['Ida', 'Liv'], 'no review without words shows');
    expect.equal([shown.reviewCount, shown.averageRating], [4, 3.5], 'and the average still covers every review');
  },

  'reputation.widget.design.ac5': async ({ h, expect }) => {
    const live = await publish(h, expect, await widgetOf(h, expect, 'Embedded reviews'));
    const host = await brandHost(h, expect);
    const frame = /<iframe[^>]*\ssrc="([^"]+)"/.exec(live.embedCode)?.[1] ?? '';
    const script = scriptSrc(live.scriptCode);
    expect.ok(frame !== '' && new URL(frame).host === host, `there is a frame on the Brand's own host (${frame})`);
    expect.ok(new URL(script).host === host, `and a script on the Brand's own host (${script})`);
    const framePage = await h.fetch(frame, { method: 'GET', headers: {} });
    const frameHtml = await framePage.text();
    expect.equal(framePage.status, 200, 'the frame opens');
    const drawn = await h.fetch(script, { method: 'GET', headers: {} });
    const scriptText = await drawn.text();
    expect.equal(drawn.status, 200, 'the script loads');
    const data = await h.fetch(`${originOf(script)}/_ps/reviews?widget=${encodeURIComponent(widgetToken(live.url))}`, { method: 'GET', headers: {} });
    const json = await data.text();
    expect.equal(data.status, 200, 'what they draw loads');
    for (const [what, text] of [['the frame code', live.embedCode], ['the script code', live.scriptCode], ['the frame page', frameHtml], ['the script', scriptText], ['what they draw', json]] as const) {
      expect.ok(!STARS.test(text), `${what} carries no star markup for search results (${STARS.exec(text)?.[0] ?? ''})`);
    }
    const shown = await seen(h, expect, live);
    expect.equal([shown.design.poweredBy, shown.brandName], [true, 'Harbor Digital'], "the widget shows 'Powered by' with Harbor Digital");
  },

  'reputation.widget.design.ac6': async ({ h, expect }) => {
    const made = await done(expect, rest(h, SAM), WidgetMake, { name: 'Shop reviews', layout: 'grid' }, "building Sam's widget");
    const message = refused(expect, await call(rest(h, SAM), WidgetSet, { id: made.id, layout: 'mosaic' }), 'invalid_input', 'setting a type that does not exist', 'layout');
    mentions(expect, message, [...TYPES], 'naming the types it takes');
    expect.equal((await read(h, expect, made)).layout, 'grid', 'the widget is unchanged');
  },

  'reputation.widget.design.ac7': async ({ h, expect }) => {
    const made = await done(expect, rest(h, SAM), WidgetMake, { name: 'Lobby reviews' }, "building Sam's widget");
    refused(expect, await call(rest(h, SAM), WidgetSet, { id: made.id, design: { colors: { star: 'golden yellow' } } }), 'invalid_input', 'setting a colour that is not a colour', 'design');
    expect.equal((await read(h, expect, made)).design, made.design, 'the widget is unchanged');
  },

  'reputation.widget.design.ac8': async ({ h, expect }) => {
    const made = await done(expect, rest(h, SAM), WidgetMake, { name: 'Menu reviews', layout: 'list' }, "building Sam's widget");
    await asLacking(h, 'reputation', ['edit'], async (d) => refused(expect, await call(d, WidgetSet, { id: made.id, layout: 'grid' }), 'forbidden', "changing the widget's type"));
    expect.equal((await read(h, expect, made)).layout, 'list', 'it is unchanged');
  },

  'reputation.widget.design.ac9': async ({ h, expect }) => {
    const live = await publish(h, expect, await widgetOf(h, expect, 'Garden reviews'));
    const was = live.design.colors;
    await done(expect, rest(h, SAM), WidgetSet, { id: live.id, design: { theme: 'custom', colors: { star: '#0e7c66', widgetBackground: '#fff4ed' } } }, "changing the widget's colours");
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), live.id, 'undoing the change');
    expect.equal((await read(h, expect, live)).design.colors, was, "the widget's colours are as before");
    const shown = await seen(h, expect, live);
    expect.equal(shown.design.colors, was, 'and visitors see them');
  },

  'reputation.widget.design.ac10': async ({ h, expect }) => {
    const made = await done(expect, rest(h, SAM), WidgetMake, { name: 'Main reviews', isDefault: true }, "building Acme's default widget");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), WidgetSet, { id: made.id, isDefault: true }), 'not_found', "Birch's Admin making it Birch's default by id");
    expect.equal((await read(h, expect, made)).isDefault, true, "Acme's default is unchanged");
  },

  'reputation.widget.design.ac11': async ({ h, expect }) => {
    const live = await publish(h, expect, await widgetOf(h, expect, 'Porch reviews'));
    const token = widgetToken(live.url);
    const data = `${originOf(scriptSrc(live.scriptCode))}/_ps/reviews?widget=${encodeURIComponent(token)}`;
    expect.equal((await h.fetch(data, { method: 'GET', headers: {} })).status, 200, 'the published widget draws');
    await done(expect, rest(h, SAM), WidgetSet, { id: live.id, status: 'draft' }, 'Sam setting it back to draft');
    refused(expect, await call(anyone(h), WidgetSeen, { widget: token }), 'not_found', 'a visitor loading it');
    const status = await poll(async () => {
      const s = (await h.fetch(data, { method: 'GET', headers: {} })).status;
      return s === 200 ? null : s;
    }, 'the draft to stop drawing', 15_000).catch(() => 200);
    expect.equal(status, 404, 'by its script or its frame, nothing is shown');
  },
  'reputation.widget.design.ac12': widgetPreviewSampleMark,
  'reputation.widget.design.ac13': widgetHandOnlyNotice,
} satisfies Bindings;

export const failing: Bindings = {};
