// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inflateSync } from 'node:zlib';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { shows, until, words } from '../sites/editor-browser.spec.ts';
import { ADMIN, addressOf, c, firstPage, getProject, heading, project, publish, savePage, section, text, web, type Project } from '../sites/helpers.ts';
import {
  ALT, BOOK, HEADLINE, SUB, TEAM, TEAM_LINE, documentOf, inEditor, libraryPicture, openAdd, panel, panelHead, propsOf, selectPart, settledSaved, shapeOf, statusOf, type Frame,
} from './editor-part3.ts';

export function pixelsOf(png: Buffer): { width: number; height: number; at(x: number, y: number): [number, number, number] } {
  let pos = 8;
  let width = 0;
  let height = 0;
  let type = 0;
  const data: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const kind = png.toString('latin1', pos + 4, pos + 8);
    const body = png.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error(`a PNG of bit depth ${body[8]} or interlaced (${body[12]}) is not read here`);
      type = body[9] ?? 0;
    } else if (kind === 'IDAT') data.push(body);
    pos += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (bpp === 0) throw new Error(`a PNG of colour type ${type} is not read here`);
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x] ?? 0;
      const a = x >= bpp ? (out[y * stride + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (out[(y - 1) * stride + x] ?? 0) : 0;
      const cc = x >= bpp && y > 0 ? (out[(y - 1) * stride + x - bpp] ?? 0) : 0;
      let p = v;
      if (filter === 1) p = v + a;
      else if (filter === 2) p = v + b;
      else if (filter === 3) p = v + ((a + b) >> 1);
      else if (filter === 4) {
        const e = a + b - cc;
        const pa = Math.abs(e - a);
        const pb = Math.abs(e - b);
        const pc = Math.abs(e - cc);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : cc);
      }
      out[y * stride + x] = p & 0xff;
    }
  }
  return { width, height, at: (x, y) => [out[y * stride + x * bpp] ?? 0, out[y * stride + x * bpp + 1] ?? 0, out[y * stride + x * bpp + 2] ?? 0] };
}

export function inkPixels(png: Buffer, inset = 4): number {
  const px = pixelsOf(png);
  const counts = new Map<string, number>();
  const seen: [number, number, number][] = [];
  for (let y = inset; y < px.height - inset; y++) {
    for (let x = inset; x < px.width - inset; x++) {
      const rgb = px.at(x, y);
      seen.push(rgb);
      const key = rgb.join(',');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  if (seen.length === 0) return 0;
  const [common] = [...counts.entries()].sort((p, q) => q[1] - p[1])[0] ?? ['0,0,0'];
  const [r, g, b] = common.split(',').map(Number) as [number, number, number];
  return seen.filter(([x, y, z]) => Math.abs(x - r) + Math.abs(y - g) + Math.abs(z - b) > 30).length;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const area = (b: Box) => Math.max(0, b.width) * Math.max(0, b.height);
function overlap(p: Box, q: Box): number {
  const w = Math.min(p.x + p.width, q.x + q.width) - Math.max(p.x, q.x);
  const hgt = Math.min(p.y + p.height, q.y + q.height) - Math.max(p.y, q.y);
  return w > 0 && hgt > 0 ? w * hgt : 0;
}
const inside = (x: number, y: number, b: Box) => x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
const round = (b: Box | null) => (b === null ? null : { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) });

interface Laid {
  tile: Box | null;
  host: Box;
  drawn: Box | null;
  drawnTag: string;
  words: Box | null;
  opacity: string;
  visibility: string;
}

async function laidOut(preview: ReturnType<Frame['locator']>, sample: string): Promise<Laid> {
  return preview.evaluate((el, said) => {
    interface R {
      x: number;
      y: number;
      width: number;
      height: number;
    }
    interface E {
      tagName: string;
      children: ArrayLike<E>;
      getBoundingClientRect(): R;
      closest(s: string): E | null;
      shadowRoot: (E & { querySelector(s: string): E | null }) | null;
    }
    interface TextNode {
      textContent: string | null;
    }
    const g = globalThis as unknown as {
      document: {
        createTreeWalker(root: unknown, show: number): { nextNode(): TextNode | null };
        createRange(): { selectNodeContents(n: TextNode): void; getBoundingClientRect(): R };
      };
      getComputedStyle(e: unknown): { opacity: string; visibility: string };
    };
    const box = (r: R) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
    const me = el as unknown as E;
    const root = me.shadowRoot;
    const pv = root?.querySelector('.pv') ?? null;
    let drawn: E | null = null;
    const look = (at: E | null, depth: number) => {
      if (!at || drawn || depth > 5) return;
      for (const kid of Array.from(at.children)) {
        if (drawn) return;
        if (kid.tagName === 'STYLE') continue;
        const r = kid.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) drawn = kid;
        else look(kid, depth + 1);
      }
    };
    look(pv, 0);
    let wordsBox: R | null = null;
    if (root) {
      const walker = g.document.createTreeWalker(root, 4);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if ((n.textContent ?? '').includes(said)) {
          const range = g.document.createRange();
          range.selectNodeContents(n);
          wordsBox = range.getBoundingClientRect();
          break;
        }
      }
    }
    const tile = me.closest('.ed-tile');
    const style = g.getComputedStyle(me);
    const d = drawn as E | null;
    return {
      tile: tile ? box(tile.getBoundingClientRect()) : null,
      host: box(me.getBoundingClientRect()),
      drawn: d ? box(d.getBoundingClientRect()) : null,
      drawnTag: d ? d.tagName : '',
      words: wordsBox ? box(wordsBox) : null,
      opacity: style.opacity,
      visibility: style.visibility,
    };
  }, sample);
}

const SECOND = 'See our prices';
const CTA_TITLE = 'Ready for your check-up?';
const CTA_BUTTON = 'Book now';
const FOOTER_NAME = 'Bayside Dental';
const FOOTER_LINE = '12 Harbour Road, Bayside. Open Monday to Saturday.';

interface Drawn {
  background: string;
  radius: string;
  borderWidth: string;
  borderStyle: string;
  paddingTop: string;
}

async function drawnOf(l: ReturnType<Frame['locator']>): Promise<Drawn> {
  return l.evaluate((el) => {
    const s = (globalThis as unknown as { getComputedStyle(e: unknown): Record<string, string> }).getComputedStyle(el);
    return { background: s['backgroundColor'] ?? '', radius: s['borderTopLeftRadius'] ?? '', borderWidth: s['borderTopWidth'] ?? '', borderStyle: s['borderTopStyle'] ?? '', paddingTop: s['paddingTop'] ?? '' };
  });
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v !== null && typeof v === 'object') return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

const HERO_LOOK = { padding: [72, null, null, null] };

async function twoButtonSite(h: Harness, expect: Expect, picture: string): Promise<Project> {
  const site = await project(h, expect, 'website', 'Bayside Dental', { who: ADMIN });
  const hero = c('hero', { headline: HEADLINE, subheadline: SUB, buttonText: BOOK, buttonHref: '/book', secondaryText: SECOND, secondaryHref: '/book', image: picture, imageAlt: ALT, layout: 'split', look: HERO_LOOK });
  await savePage(h, expect, site, firstPage(site).id, { document: web([hero, section(heading(TEAM), text(TEAM_LINE))]) }, ADMIN);
  return getProject(h, expect, site.id, ADMIN);
}

async function footerSite(h: Harness, expect: Expect): Promise<Project> {
  const site = await project(h, expect, 'website', 'Bayside Dental', { who: ADMIN });
  const hero = c('hero', { headline: HEADLINE, subheadline: SUB, buttonText: BOOK, buttonHref: '/book', layout: 'centered' });
  await savePage(h, expect, site, firstPage(site).id, { document: web([hero, section(heading(TEAM), text(TEAM_LINE)), c('footer', { name: FOOTER_NAME, text: FOOTER_LINE })]) }, ADMIN);
  return getProject(h, expect, site.id, ADMIN);
}

const styles = (editor: Frame) => panel(editor).locator('.ed-tabs button', { hasText: 'Styles' });
const heroLook = async (h: Harness, expect: Expect, site: Project) => propsOf((await documentOf(h, expect, site)).body[0])['look'];

function heroClass(html: string): string {
  const tag = /<section[^>]*class="([^"]*\bps-b-hero\b[^"]*)"/.exec(html)?.[1] ?? '';
  return tag.split(/\s+/).find((x) => /^ps-n\d+$/.test(x)) ?? '';
}

const checks: AttackChecks = {
  async "each Add panel preview's drawing is visible inside its tile: a size, inside the tile, its words there, and not one blank colour"({ h, expect }) {
    const site = await footerSite(h, expect);
    const { page, editor } = await inEditor(h, expect, site);
    try {
      const search = await openAdd(expect, editor);
      const wanted: [string, string, string, (m: string) => boolean][] = [
        ['Hero', 'hero', 'Your headline here', (m) => m.includes('ps-b-hero')],
        ['Call to action', 'cta', 'Your headline here', (m) => m.includes('ps-b-cta')],
        ['Features', 'features', 'Your headline here', (m) => m.includes('ps-b-features')],
        ['Footer', 'footer', 'Your headline here', (m) => m.includes('ps-b-footer')],
        ['Heading', 'heading', 'Your headline here', (m) => /<h[1-6][^>]*>/.test(m)],
        ['Text', 'text', 'One or two lines about what this part says.', (m) => /<p[^>]*>/.test(m)],
        ['Button', 'button', 'Get started', (m) => m.includes('Get started')],
      ];
      for (const [query, type, sample, holds] of wanted) {
        await search.fill(query);
        const tile = editor.locator(`.ed-tile[data-part="${type}"]`).first();
        const preview = tile.locator('.ed-preview').first();
        expect.ok(await shows(preview, 10_000), `the ${query} tile has a drawn preview (the panel shows: ${(await words(panel(editor), 300)).slice(0, 200)})`);
        await preview.scrollIntoViewIfNeeded().catch(() => undefined);
        const markup = (await preview.evaluate((el) => (el as unknown as { shadowRoot: { innerHTML: string } | null }).shadowRoot?.innerHTML ?? null).catch(() => null)) ?? '';
        expect.ok(holds(markup) && markup.includes(sample), `its shadow root holds the ${query}'s markup and words (${markup.slice(0, 300)})`);
        let laid = await laidOut(preview, sample);
        await until(async () => {
          laid = await laidOut(preview, sample);
          return laid.drawn !== null && laid.words !== null && laid.words.width > 0;
        }, 5_000);
        const seen = JSON.stringify({ tile: round(laid.tile), host: round(laid.host), drawn: round(laid.drawn), drawnTag: laid.drawnTag, words: round(laid.words), opacity: laid.opacity, visibility: laid.visibility });
        expect.ok(laid.host.width >= 40 && laid.host.height >= 40 && laid.opacity !== '0' && laid.visibility === 'visible', `the ${query} preview has a box a person sees (${seen})`);
        expect.ok(laid.tile !== null && overlap(laid.host, laid.tile) >= 0.9 * area(laid.host), `the ${query} preview sits inside its tile (${seen})`);
        const drawn = laid.drawn;
        expect.ok(drawn !== null && drawn.width >= 4 && drawn.height >= 4, `the ${query} drawing has a size (${seen})`);
        if (drawn !== null) {
          const shared = overlap(drawn, laid.host);
          expect.ok(shared >= 0.5 * Math.min(area(drawn), area(laid.host)), `the ${query} drawing is inside its preview, not off to the side: at least half of it shows there (${seen})`);
        }
        const w = laid.words;
        expect.ok(w !== null && w.width > 0 && w.height > 0 && inside(w.x + w.width / 2, w.y + w.height / 2, laid.host), `the ${query} preview shows "${sample}" inside its box (${seen})`);
        const ink = inkPixels(await preview.screenshot());
        expect.ok(ink >= 100, `the ${query} preview is not one blank colour: ${ink} of its pixels are drawn (${seen})`);
      }
    } finally {
      await page.context().close();
    }
  },

  async "a hero's button picked on the canvas takes Fill and Corners from the Styles tab: look.parts.button saves, and only that button changes on the canvas and the published page"({ h, expect }) {
    const picture = await libraryPicture(h, expect, `bayside-room-${Date.now().toString(36)}.png`, [14, 124, 102]);
    const site = await twoButtonSite(h, expect, picture.url);
    const { page, editor, canvas } = await inEditor(h, expect, site);
    try {
      const buttonOn = canvas.locator('section.ps-b-hero .ps-part-button').first();
      const secondOn = canvas.locator('section.ps-b-hero .ps-part-secondary').first();
      const heroOn = canvas.locator('section.ps-b-hero').first();
      expect.ok(await shows(buttonOn, 10_000) && await shows(secondOn, 5_000), `the canvas draws both buttons with their part classes (the hero: ${(await heroOn.innerHTML().catch(() => '')).slice(0, 400)})`);
      const before = { button: await drawnOf(buttonOn), second: await drawnOf(secondOn), hero: await drawnOf(heroOn) };
      expect.equal(before.hero.paddingTop, '72px', "the canvas draws the hero's own look first");
      await selectPart(canvas, 'section.ps-b-hero');
      expect.ok(await until(async () => /Hero/.test(await panelHead(editor)), 10_000), `the hero is selected (the settings read: ${await panelHead(editor)})`);
      await canvas.getByText(BOOK, { exact: true }).first().click({ force: true });
      expect.ok(await until(async () => /Button/.test(await panelHead(editor)) && /in Hero/i.test(await panelHead(editor)), 10_000), `the button is picked (the settings read: ${await panelHead(editor)})`);
      await styles(editor).click();
      const fill = panel(editor).locator('input[aria-label="Fill colour"]');
      expect.ok(await shows(fill, 10_000), `with the button picked the Styles tab offers its Fill (it shows: ${(await words(panel(editor), 800)).slice(0, 600)})`);
      expect.ok(await shows(panel(editor).locator('input[aria-label="Words colour"]'), 3_000), "and its words' colour");
      await fill.fill('#b4235a');
      const corners = panel(editor).locator('input[aria-label="Corner radius"]');
      await corners.click();
      await corners.pressSequentially('14');
      const want = { ...HERO_LOOK, parts: { button: { background: '#b4235a', radius: 14 } } };
      const saved = await until(async () => canon(await heroLook(h, expect, site)) === canon(want), 15_000);
      expect.ok(saved, `the hero's look saves its own look and look.parts.button alone (saved: ${JSON.stringify(await heroLook(h, expect, site))}; the Fill reads ${await fill.inputValue().catch(() => '?')}, Corners ${await corners.inputValue().catch(() => '?')}; the status: ${await statusOf(page).innerText().catch(() => '')})`);
      expect.equal(await settledSaved(page), 'Saved', 'the editor says Saved');
      const after = { button: await drawnOf(buttonOn), second: await drawnOf(secondOn), hero: await drawnOf(heroOn) };
      expect.equal({ background: after.button.background, radius: after.button.radius }, { background: 'rgb(180, 35, 90)', radius: '14px' }, `the canvas draws the button with its fill and corners (before: ${JSON.stringify(before.button)})`);
      expect.equal(after.second, before.second, 'the second button on the canvas is as it was');
      expect.equal(after.hero, before.hero, 'the hero itself on the canvas is as it was');
      const live = await publish(h, expect, await getProject(h, expect, site.id, ADMIN), ADMIN);
      const visitor = await page.context().newPage();
      await visitor.goto(addressOf(live), { waitUntil: 'load' });
      const html = await visitor.content();
      const cls = heroClass(html);
      expect.ok(cls !== '' && html.includes(`.${cls} .ps-part-button{`), `the published hero carries its look's class and a rule for its button (class "${cls}"; rules: ${JSON.stringify([...html.matchAll(/\.ps-n\d+[^{]*\{[^}]*\}/g)].map((m) => m[0]))})`);
      expect.ok(!/\.ps-part-secondary\{/.test(html), 'and no rule for the second button');
      const liveButton = visitor.locator('section.ps-b-hero .ps-part-button').first();
      const liveSecond = visitor.locator('section.ps-b-hero .ps-part-secondary').first();
      expect.ok(await shows(liveButton, 10_000) && await shows(liveSecond, 5_000), 'the published hero shows both buttons');
      const onLive = { button: await drawnOf(liveButton), second: await drawnOf(liveSecond), hero: await drawnOf(visitor.locator('section.ps-b-hero').first()) };
      expect.equal({ background: onLive.button.background, radius: onLive.button.radius }, { background: 'rgb(180, 35, 90)', radius: '14px' }, 'the published button has its fill and corners');
      expect.ok(onLive.second.background !== 'rgb(180, 35, 90)' && onLive.second.radius !== '14px', `the published second button keeps its own look (${JSON.stringify(onLive.second)})`);
      expect.equal(onLive.hero.paddingTop, '72px', "the published hero keeps its own look (space inside at the top)");
      expect.ok(onLive.hero.background !== 'rgb(180, 35, 90)', `and its own background (${onLive.hero.background})`);
    } finally {
      await page.context().close();
    }
  },

  async "a hero's picture picked on the canvas takes Corners and Border from the Styles tab: look.parts.image saves, and only the picture changes on the canvas and the published page"({ h, expect }) {
    const picture = await libraryPicture(h, expect, `bayside-room-${Date.now().toString(36)}.png`, [14, 124, 102]);
    const site = await twoButtonSite(h, expect, picture.url);
    const { page, editor, canvas } = await inEditor(h, expect, site);
    try {
      const imgOn = canvas.locator('section.ps-b-hero img.ps-part-image').first();
      const buttonOn = canvas.locator('section.ps-b-hero .ps-part-button').first();
      const heroOn = canvas.locator('section.ps-b-hero').first();
      expect.ok(await shows(imgOn, 10_000), `the canvas draws the hero's picture with its part class (the hero: ${(await heroOn.innerHTML().catch(() => '')).slice(0, 400)})`);
      const before = { img: await drawnOf(imgOn), button: await drawnOf(buttonOn), hero: await drawnOf(heroOn) };
      await selectPart(canvas, 'section.ps-b-hero');
      expect.ok(await until(async () => /Hero/.test(await panelHead(editor)), 10_000), `the hero is selected (the settings read: ${await panelHead(editor)})`);
      await imgOn.click({ force: true });
      expect.ok(await until(async () => /Picture/.test(await panelHead(editor)), 10_000), `the picture is picked (the settings read: ${await panelHead(editor)})`);
      await styles(editor).click();
      const corners = panel(editor).locator('input[aria-label="Corner radius"]');
      expect.ok(await shows(corners, 10_000), `with the picture picked the Styles tab offers Corners (it shows: ${(await words(panel(editor), 800)).slice(0, 600)})`);
      expect.ok(await shows(panel(editor).locator('input[aria-label="Fill colour"]'), 3_000), 'and a Fill');
      await corners.click();
      await corners.pressSequentially('20');
      const width = panel(editor).locator('input[aria-label="Border width"]');
      await width.click();
      await width.pressSequentially('3');
      const want = { ...HERO_LOOK, parts: { image: { radius: 20, border: { width: 3, style: 'solid' } } } };
      const saved = await until(async () => canon(await heroLook(h, expect, site)) === canon(want), 15_000);
      expect.ok(saved, `the hero's look saves its own look and look.parts.image alone (saved: ${JSON.stringify(await heroLook(h, expect, site))}; Corners reads ${await corners.inputValue().catch(() => '?')}, Border ${await width.inputValue().catch(() => '?')}; the status: ${await statusOf(page).innerText().catch(() => '')})`);
      expect.equal(await settledSaved(page), 'Saved', 'the editor says Saved');
      const after = { img: await drawnOf(imgOn), button: await drawnOf(buttonOn), hero: await drawnOf(heroOn) };
      expect.equal({ radius: after.img.radius, borderWidth: after.img.borderWidth, borderStyle: after.img.borderStyle }, { radius: '20px', borderWidth: '3px', borderStyle: 'solid' }, `the canvas draws the picture with its corners and border (before: ${JSON.stringify(before.img)})`);
      expect.equal(after.button, before.button, 'the button on the canvas is as it was');
      expect.equal(after.hero, before.hero, 'the hero itself on the canvas is as it was');
      const live = await publish(h, expect, await getProject(h, expect, site.id, ADMIN), ADMIN);
      const visitor = await page.context().newPage();
      await visitor.goto(addressOf(live), { waitUntil: 'load' });
      const html = await visitor.content();
      const cls = heroClass(html);
      expect.ok(cls !== '' && html.includes(`.${cls} .ps-part-image{`), `the published hero carries a rule for its picture (class "${cls}"; rules: ${JSON.stringify([...html.matchAll(/\.ps-n\d+[^{]*\{[^}]*\}/g)].map((m) => m[0]))})`);
      const liveImg = visitor.locator('section.ps-b-hero img.ps-part-image').first();
      expect.ok(await shows(liveImg, 10_000), 'the published hero shows its picture');
      const onLive = { img: await drawnOf(liveImg), button: await drawnOf(visitor.locator('section.ps-b-hero .ps-part-button').first()), hero: await drawnOf(visitor.locator('section.ps-b-hero').first()) };
      expect.equal({ radius: onLive.img.radius, borderWidth: onLive.img.borderWidth, borderStyle: onLive.img.borderStyle }, { radius: '20px', borderWidth: '3px', borderStyle: 'solid' }, 'the published picture has its corners and border');
      expect.ok(onLive.button.radius !== '20px' && onLive.button.borderWidth !== '3px', `the published button keeps its own look (${JSON.stringify(onLive.button)})`);
      expect.equal(onLive.hero.paddingTop, '72px', 'the published hero keeps its own look');
      expect.ok(onLive.hero.borderWidth !== '3px' && onLive.hero.radius !== '20px', `and gets neither the picture's border nor its corners (${JSON.stringify(onLive.hero)})`);
    } finally {
      await page.context().close();
    }
  },

  async "a Size typed for the hero's button does not follow to a button picked in another section: its Size field is empty and its look.parts.button gets no 20"({ h, expect }) {
    const picture = await libraryPicture(h, expect, `bayside-room-${Date.now().toString(36)}.png`, [14, 124, 102]);
    const site = await twoButtonSite(h, expect, picture.url);
    const cta = c('cta', { title: CTA_TITLE, text: 'New patients are seen within the week.', buttonText: CTA_BUTTON, buttonHref: '/book' });
    const doc = await documentOf(h, expect, site);
    await savePage(h, expect, site, firstPage(site).id, { document: web([...doc.body, cta]) }, ADMIN);
    const { page, editor, canvas } = await inEditor(h, expect, await getProject(h, expect, site.id, ADMIN));
    const ctaLook = async () => propsOf((await documentOf(h, expect, site)).body.find((n) => n.type === 'cta'))['look'];
    try {
      await selectPart(canvas, 'section.ps-b-hero');
      expect.ok(await until(async () => /Hero/.test(await panelHead(editor)), 10_000), `the hero is selected (the settings read: ${await panelHead(editor)})`);
      await canvas.getByText(BOOK, { exact: true }).first().click({ force: true });
      expect.ok(await until(async () => /Button/.test(await panelHead(editor)) && /in Hero/i.test(await panelHead(editor)), 10_000), `the hero's button is picked (the settings read: ${await panelHead(editor)})`);
      await styles(editor).click();
      const size = panel(editor).locator('input[aria-label="Words size"]');
      expect.ok(await shows(size, 10_000), `the Styles tab offers the button's Size (it shows: ${(await words(panel(editor), 800)).slice(0, 600)})`);
      await size.click();
      await size.pressSequentially('20');
      const want = { ...HERO_LOOK, parts: { button: { fontSize: 20 } } };
      expect.ok(await until(async () => canon(await heroLook(h, expect, site)) === canon(want), 15_000), `the hero's button saves Size 20 (saved: ${JSON.stringify(await heroLook(h, expect, site))}; the field reads ${await size.inputValue().catch(() => '?')})`);
      expect.equal(await settledSaved(page), 'Saved', 'the editor says Saved');
      await selectPart(canvas, 'section.ps-b-cta');
      expect.ok(await until(async () => /Call to action/i.test(await panelHead(editor)) && !/Button/.test(await panelHead(editor)), 10_000), `the Call to action is selected (the settings read: ${await panelHead(editor)})`);
      await canvas.getByText(CTA_BUTTON, { exact: true }).first().click({ force: true });
      expect.ok(await until(async () => /Button/.test(await panelHead(editor)) && /Call to action/i.test(await panelHead(editor)), 10_000), `the Call to action's button is picked (the settings read: ${await panelHead(editor)})`);
      await styles(editor).click();
      const other = panel(editor).locator('input[aria-label="Words size"]');
      expect.ok(await shows(other, 10_000), `the Styles tab offers that button's Size (it shows: ${(await words(panel(editor), 800)).slice(0, 600)})`);
      expect.equal(await other.inputValue(), '', "the Call to action's button's Size field is empty, not the hero's 20");
      await page.waitForTimeout(1_500);
      expect.equal(await settledSaved(page), 'Saved', 'the editor says Saved');
      const saved = await ctaLook();
      expect.ok(saved === undefined || (saved as { parts?: { button?: { fontSize?: unknown } } }).parts?.button?.fontSize === undefined, `the Call to action's look gets no Size (its look: ${JSON.stringify(saved)})`);
      expect.equal(canon(await heroLook(h, expect, site)), canon(want), "the hero's button keeps its Size 20");
      const ctaFont = await canvas.locator('section.ps-b-cta .ps-part-button').first().evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { fontSize: string } }).getComputedStyle(el).fontSize);
      expect.ok(ctaFont !== '20px', `the canvas draws the Call to action's button at its own size (${ctaFont})`);
    } finally {
      await page.context().close();
    }
  },

  async 'with nothing selected, a Button, a section and an Image added from the Add panel each land before the footer and save; the Image with its placeholder, 640 wide'({ h, expect }) {
    const site = await footerSite(h, expect);
    const steps: [string, string, string[]][] = [
      ['Button', 'button', ['hero[]', 'section[heading,text]', 'section[button]', 'footer[]']],
      ['Call to action', 'cta', ['hero[]', 'section[heading,text]', 'section[button]', 'cta[]', 'footer[]']],
      ['Image', 'image', ['hero[]', 'section[heading,text]', 'section[button]', 'cta[]', 'section[image]', 'footer[]']],
    ];
    for (const [query, type, want] of steps) {
      const { page, editor } = await inEditor(h, expect, await getProject(h, expect, site.id, ADMIN));
      try {
        expect.ok(!/Hero|Section|Heading|Button|Call to action|Footer/.test(await panelHead(editor)), `nothing is selected when the editor opens (the settings read: ${await panelHead(editor)})`);
        const search = await openAdd(expect, editor);
        await search.fill(query);
        const tile = editor.locator(`.ed-tile[data-part="${type}"]`).first();
        expect.ok(await shows(tile, 5_000), `the Add panel offers ${query}`);
        await tile.click();
        const placed = await until(async () => JSON.stringify(await shapeOf(h, expect, site)) === JSON.stringify(want), 15_000);
        expect.ok(placed, `with nothing selected the ${query} goes before the footer and saves (saved: ${JSON.stringify(await shapeOf(h, expect, site))}; the status: ${await statusOf(page).innerText().catch(() => '')})`);
        expect.equal(await settledSaved(page), 'Saved', `the editor says Saved after the ${query}`);
      } finally {
        await page.context().close();
      }
    }
    const body = (await documentOf(h, expect, site)).body;
    const props = propsOf(body[4]?.children?.[0]);
    expect.ok(typeof props['src'] === 'string' && props['src'].startsWith('data:image/png;base64,'), `the Image saves its grey placeholder picture (src: ${String(props['src']).slice(0, 60)})`);
    expect.equal(props['width'], 640, 'the Image saves 640 wide');
    const live = await publish(h, expect, await getProject(h, expect, site.id, ADMIN), ADMIN);
    const { page } = await inEditor(h, expect, await getProject(h, expect, site.id, ADMIN));
    try {
      const visitor = await page.context().newPage();
      await visitor.goto(addressOf(live), { waitUntil: 'load' });
      const order = await visitor.evaluate(() => {
        const all = Array.from((globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<unknown> } }).document.querySelectorAll('*'));
        const first = (s: string) => {
          const found = (globalThis as unknown as { document: { querySelector(s: string): unknown } }).document.querySelector(s);
          return found === null ? -1 : all.indexOf(found);
        };
        return { hero: first('.ps-b-hero'), cta: first('.ps-b-cta'), image: first('img[src^="data:image/png"]'), footer: first('footer.ps-b-footer') };
      });
      expect.ok(order.hero >= 0 && order.cta > order.hero && order.image > order.cta && order.footer > order.image, `the published page ends with its footer, after the added parts (places: ${JSON.stringify(order)})`);
      expect.ok(await shows(visitor.locator('img[src^="data:image/png"]').first(), 10_000), 'the published page shows the placeholder picture');
    } finally {
      await page.context().close();
    }
  },
};

export default checks;
