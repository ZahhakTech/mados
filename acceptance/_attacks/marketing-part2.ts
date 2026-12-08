// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { appPage, openInEditor, shows, until, words } from '../sites/editor-browser.spec.ts';
import {
  ADMIN, NEW_YORK, S, USER, acmeHome, addressOf, done, firstPage, form, funnelWith, getProject, heading, pageOf, poll, publish, publishForm, rest, savePage, section, submit, text, view, visitorFrom, web, type Component, type Project,
} from '../sites/helpers.ts';

type Frame = ReturnType<BrowserPage['frameLocator']>;

const rgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

async function builder(h: Harness, expect: Expect, projectId: string, formId: string, part: 'fields' | 'design', who = USER) {
  const { page, at } = await appPage(h, who);
  await page.goto(`${at(`sites/${projectId}`)}?view=${part}`);
  expect.ok(await shows(page.locator(`[data-testid="form-builder"][data-form-id="${formId}"]`), 30_000), `the form's builder opens (the page shows: ${await words(page)})`);
  return page;
}

const previewFrame = (page: BrowserPage): Frame => page.frameLocator('[data-testid="form-preview-frame"]');

const askAi = (editor: Frame) => editor.getByRole('complementary').filter({ hasText: 'Ask AI' });

async function sectionsSaved(h: Harness, expect: Expect, site: Project): Promise<string[][]> {
  const p = await getProject(h, expect, site.id, ADMIN);
  const doc = p.pages.find((x) => x.id === firstPage(site).id)?.document as { body?: Component[] } | undefined;
  return (doc?.body ?? []).map((s) => (s.children ?? []).map((c) => String((c.props as Record<string, unknown>)['text'] ?? c.type)));
}

const INTRO = 'Gentle dentistry in Bayside';
const INTRO_LINE = 'Check-ups, cleaning and whitening for the whole family.';
const BOOK = 'Book a check-up';
const PAGE_BACKGROUND = '#fbfdfb';
const PRIMARY = '#0e7c66';

async function dentalInEditor(h: Harness, expect: Expect) {
  const site = await acmeHome(h, expect, { who: ADMIN });
  const saved = await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading(INTRO), text(INTRO_LINE)), section(heading(BOOK))]) }, ADMIN);
  done(expect, rest(h, ADMIN), S.StylesUpdate, { projectId: site.id, expectedVersion: saved.project.version, tokens: { 'colour.background': PAGE_BACKGROUND, 'colour.primary': PRIMARY } }, "the site's colours");
  const { page, at } = await appPage(h, ADMIN);
  const { editor, status } = await openInEditor(expect, page, at, site, h);
  expect.equal(status, 'Saved', `the editor has read the page (it shows: ${await words(editor)})`);
  expect.ok(await shows(askAi(editor), 15_000), `the 'Ask AI' panel shows (the editor shows: ${await words(editor)})`);
  const canvas = editor.frameLocator('#preview-frame');
  expect.ok(await shows(canvas.getByRole('heading', { name: BOOK }), 30_000), `with Ask AI open, the canvas is the editable page (the editor shows: ${await words(editor)}; the canvas shows: ${await words(canvas)})`);
  return { site, page, editor, canvas };
}

async function barButton(editor: Frame, canvas: Frame, name: 'Move up' | 'Move down') {
  for (const where of [canvas, editor]) {
    const b = where.locator(`button[title="${name}"]`);
    if ((await b.count()) > 0 && (await b.first().isVisible())) return b.first();
  }
  return null;
}

async function selectSection(canvas: Frame, index: number): Promise<void> {
  await canvas.locator('section').nth(index).click({ position: { x: 6, y: 6 }, force: true });
}

const checks: AttackChecks = {
  async "a form's Design part shows the starting designs, and picking one changes the preview"({ h, expect }) {
    const f = await form(h, expect, 'Harbour Pilates trial class', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const page = await builder(h, expect, f.projectId, f.id, 'design');
    try {
      const gallery = page.locator('[data-testid="form-design-gallery"]');
      expect.ok(await shows(gallery, 30_000), `the Design part shows the starting designs (the page shows: ${await words(page)})`);
      expect.equal(await gallery.locator('[data-testid="design-starter"]').count(), 6, 'six of them');
      const card = () => previewFrame(page).locator('.ps-card').evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string } }).getComputedStyle(el).backgroundColor);
      expect.ok(await shows(previewFrame(page).locator('.ps-card'), 30_000), 'the preview shows the form');
      const before = await card();
      await gallery.locator('[data-starter="midnight-gold"]').click();
      const changed = await until(async () => (await card().catch(() => before)) === rgb('#111827'), 20_000);
      expect.ok(changed, `picking Midnight gold turns the preview's card navy (it was ${before}, now ${await card().catch(() => 'unread')})`);
      const read = await rest(h, USER).call('sites.forms.get', { id: f.id });
      const design = read.ok ? (read.data as { design?: { tokens?: Record<string, string> } }).design : undefined;
      expect.equal(design?.tokens?.['colour.primary'], '#d4a24c', "and the form's draft keeps Midnight gold's colour");
    } finally {
      await page.context().close();
    }
  },

  async "a Site's Styles part shows the starting designs, and two picked in a row both apply"({ h, expect }) {
    const site = await acmeHome(h, expect, { who: USER });
    const { page, at } = await appPage(h, USER);
    try {
      await page.goto(`${at(`sites/${site.id}`)}?view=styles`);
      const gallery = page.locator('[data-testid="site-design-gallery"]');
      expect.ok(await shows(gallery, 30_000), `the Styles part shows the starting designs (the page shows: ${await words(page)})`);
      expect.equal(await gallery.locator('[data-testid="design-starter"]').count(), 6, 'six of them');
      const primary = async () => (await getProject(h, expect, site.id)).styles.tokens['colour.primary'];
      await gallery.locator('[data-starter="warm-studio"]').click();
      expect.ok(await until(async () => (await primary()) === '#c2410c', 15_000), `Warm studio's main colour is saved (it is ${await primary()})`);
      await gallery.locator('[data-starter="mint-calm"]').click();
      const second = await until(async () => (await primary()) === PRIMARY, 15_000);
      expect.ok(second, `then Mint calm's, picked straight after (it is ${await primary()}; the page shows: ${(await words(page, 600)).slice(0, 400)})`);
    } finally {
      await page.context().close();
    }
  },

  async "Pick a part in the form builder's preview opens Ask AI naming the question and the form"({ h, expect }) {
    const f = await form(h, expect, 'Harbour Pilates trial class', [
      { key: 'name', label: 'Your name', type: 'text', required: true },
      { key: 'class', label: 'Which class would you like?', type: 'choice', options: ['Mat', 'Reformer'] },
    ]);
    for (const part of ['fields', 'design'] as const) {
      const page = await builder(h, expect, f.projectId, f.id, part);
      try {
        const pick = page.locator('[data-testid="form-preview-pick"]');
        expect.ok(await shows(pick, 30_000), `the ${part} part's preview offers Pick a part (the page shows: ${await words(page)})`);
        const question = previewFrame(page).locator('.ps-field[data-key="class"]');
        expect.ok(await shows(question, 30_000), 'the preview shows the question');
        await pick.click();
        const outlined = await until(async () => ((await previewFrame(page).locator('html').getAttribute('class')) ?? '').includes('ps-picking'), 5_000);
        expect.ok(outlined, `pressing Pick a part outlines the preview's parts (${part})`);
        await question.locator('.ps-label').click();
        const box = page.getByTestId('assistant-input');
        expect.ok(await shows(box, 10_000), `clicking the question opens Ask AI (${part}; the page shows: ${(await words(page)).slice(0, 300)})`);
        const chip = page.getByTestId('assistant-chip');
        expect.ok(await shows(chip, 10_000), `a chip names what the ask is about (${part})`);
        const named = (await chip.innerText()).trim();
        expect.ok(named.includes('Which class would you like?') && named.includes(f.name), `the chip names the question and the form (${part}: ${named})`);
        const asked = await box.inputValue();
        expect.equal(asked, '', `the box is empty: no id or key in its words (${part})`);
        let body = '';
        const heard = (request: { method(): string; url(): string; postData(): string | null }) => {
          if (request.method() === 'POST' && request.url().includes('/assistant/messages/send')) body = request.postData() ?? '';
        };
        page.on('request', heard);
        h.fakes.ai.script([{ text: `Noted (${part}).` }]);
        await box.fill('Make this question stand out');
        await page.getByTestId('assistant-send').click();
        expect.ok(await until(async () => body !== '', 15_000), `the ask is sent (${part})`);
        page.off('request', heard);
        const sent = JSON.parse(body) as { context?: { about?: unknown }; input?: { context?: { about?: unknown } } };
        expect.equal(sent.context?.about ?? sent.input?.context?.about, [{ kind: 'form', id: f.id, part: 'class' }], `the send names the form id and the question's key (${part})`);
        expect.ok(!((await previewFrame(page).locator('html').getAttribute('class')) ?? '').includes('ps-picking'), 'and pick mode ends');
      } finally {
        await page.context().close();
      }
    }
  },

  async "a funnel's Stats part has a row per step in order with a visitor's view and opt-in; a website has no Stats part"({ h, expect }) {
    const funnel = await publish(h, expect, await funnelWith(h, expect, 'Bayside Dental new patients', ['opt-in', 'book', 'thank you']));
    const signup = await publishForm(h, expect, await form(h, expect, 'Bayside Dental sign-up', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }]));
    const step = addressOf(funnel, pageOf(funnel, 'opt-in').path);
    const maya = visitorFrom(h, { ...NEW_YORK, address: '72.229.31.44' }).driver;
    const seen = await view(maya, step);
    expect.ok(seen.ok, `Maya's view of the opt-in step counts (${JSON.stringify(seen).slice(0, 200)})`);
    const sent = await submit(maya, signup.id, { email: `maya.patel.${Date.now().toString(36)}@example.com` }, { pageUrl: step });
    expect.ok(sent.ok, `Maya signs up on it (${JSON.stringify(sent).slice(0, 200)})`);
    await h.engine?.settle();
    const period = { from: new Date(h.clock.now() - 86_400_000).toISOString(), to: new Date(h.clock.now() + 86_400_000).toISOString() };
    await poll(async () => {
      const read = await done(expect, rest(h, USER), S.FunnelStats, { projectId: funnel.id, ...period }, "the funnel's figures");
      const first = read.steps[0];
      return first && first.views === 1 && first.optIns === 1 ? read : null;
    }, "the step's view and opt-in", 30_000).catch(() => null);
    const { page, at } = await appPage(h, USER);
    try {
      await page.goto(at(`sites/${funnel.id}`), { waitUntil: 'domcontentloaded' });
      const part = page.locator('[data-testid="part-stats"]');
      expect.ok(await shows(part, 30_000), `the funnel's page offers Stats (the page shows: ${await words(page)})`);
      await part.click();
      const stats = page.locator('[data-testid="part-stats-view"]');
      expect.ok(await shows(stats, 15_000), 'Stats opens');
      const rows = stats.locator('[data-testid="funnel-stat-row"]');
      expect.ok(await until(async () => (await rows.count()) === 3, 15_000), `a row per step (rows: ${await rows.count()}; it shows: ${await words(stats, 600)})`);
      const cells = async (i: number) => (await rows.nth(i).locator('td').allTextContents()).map((x) => x.trim());
      const shown = await Promise.all([0, 1, 2].map(cells));
      expect.equal(shown.map((c) => (c[0] ?? '').replace(/^\d+/, '')), ['opt-in', 'book', 'thank you'], 'in step order');
      expect.equal([shown[0]?.[1], shown[0]?.[2], shown[0]?.[3]], ['1', '1', '1'], `the opt-in step: 1 view, 1 unique, 1 opt-in (its cells: ${JSON.stringify(shown[0])})`);
      expect.equal([shown[1]?.[1], shown[1]?.[3]], ['0', '0'], 'the next step: nothing yet');

      const site = await acmeHome(h, expect, { who: USER });
      const other = await page.context().newPage();
      await other.goto(at(`sites/${site.id}`), { waitUntil: 'domcontentloaded' });
      expect.ok(await shows(other.locator('[data-testid="part-styles"]'), 30_000), `the website's page lists its parts (it shows: ${await words(other)})`);
      expect.equal(await other.locator('[data-testid="part-stats"]').count(), 0, 'a website has no Stats part');
    } finally {
      await page.context().close();
    }
  },

  async 'with Ask AI open, a click on the canvas selects the part, shows its settings and makes it a chip in the Ask AI box'({ h, expect }) {
    const { page, editor, canvas } = await dentalInEditor(h, expect);
    try {
      await canvas.getByRole('heading', { name: BOOK }).click();
      const field = editor.locator('input[name="text"]');
      expect.ok(await shows(field, 15_000), `the heading's settings show (the editor shows: ${await words(editor)})`);
      expect.equal(await field.inputValue(), BOOK, "they are the heading's");
      const chips = askAi(editor).getByTestId('ed-ask-chip');
      expect.ok(await until(async () => (await chips.count()) === 1, 10_000), `the heading is a chip in the Ask AI box (the panel shows: ${await words(askAi(editor))})`);
      expect.ok(/heading/i.test(await chips.first().innerText()), `named as a heading (${await chips.first().innerText()})`);
      await field.fill(`${BOOK} today`);
      await page.waitForTimeout(1_500);
      expect.equal(await chips.count(), 1, 'typing in the part keeps one chip');
    } finally {
      await page.context().close();
    }
  },

  async "the selected part's bar moves it up and down, saving each move, inside a section too; undo keeps the phone view"({ h, expect }) {
    const { site, page, editor, canvas } = await dentalInEditor(h, expect);
    try {
      await selectSection(canvas, 1);
      expect.ok(await until(async () => (await barButton(editor, canvas, 'Move up')) !== null, 10_000), `selecting the second section shows Move up on its bar (the canvas shows: ${await words(canvas)})`);
      await (await barButton(editor, canvas, 'Move up'))?.click();
      const movedUp = await until(async () => (await sectionsSaved(h, expect, site))[0]?.[0] === BOOK, 15_000);
      expect.ok(movedUp, `Move up puts the section first and saves (saved: ${JSON.stringify(await sectionsSaved(h, expect, site))})`);
      await selectSection(canvas, 1);
      await page.waitForTimeout(300);
      await (await barButton(editor, canvas, 'Move up'))?.click();
      const back = await until(async () => (await sectionsSaved(h, expect, site))[0]?.[0] === INTRO, 15_000);
      expect.ok(back, `moving the other section up puts the page back (saved: ${JSON.stringify(await sectionsSaved(h, expect, site))})`);
      await selectSection(canvas, 0);
      expect.ok(await until(async () => (await barButton(editor, canvas, 'Move down')) !== null && (await (await barButton(editor, canvas, 'Move down'))?.isEnabled()) === true, 10_000), 'the first section offers Move down');
      await (await barButton(editor, canvas, 'Move down'))?.click();
      const down = await until(async () => (await sectionsSaved(h, expect, site))[1]?.[0] === INTRO, 15_000);
      expect.ok(down, `Move down puts the first section second (saved: ${JSON.stringify(await sectionsSaved(h, expect, site))})`);
      await canvas.getByText(INTRO_LINE).click();
      expect.ok(await until(async () => (await (await barButton(editor, canvas, 'Move up'))?.isEnabled()) === true, 10_000), 'the line under its heading has Move up');
      await (await barButton(editor, canvas, 'Move up'))?.click();
      const inner = await until(async () => JSON.stringify((await sectionsSaved(h, expect, site))[1]) === JSON.stringify([INTRO_LINE, INTRO]), 15_000);
      expect.ok(inner, `Move up inside a section moves the line above its heading (saved: ${JSON.stringify(await sectionsSaved(h, expect, site))})`);
      const phone = editor.locator('.ed-seg button', { hasText: 'Phone' });
      await phone.click();
      expect.ok(await until(async () => (await phone.getAttribute('aria-pressed')) === 'true', 5_000), 'the phone view is on');
      await editor.locator('button[title="Undo"]').click();
      const undone = await until(async () => JSON.stringify((await sectionsSaved(h, expect, site))[1]) === JSON.stringify([INTRO, INTRO_LINE]), 15_000);
      expect.ok(undone, `undo puts the line back under the heading (saved: ${JSON.stringify(await sectionsSaved(h, expect, site))})`);
      expect.equal(await phone.getAttribute('aria-pressed'), 'true', 'and the phone view stays');
      const width = await editor.locator('.ed-frame').first().evaluate((el) => (el as unknown as { style: { width: string } }).style.width);
      expect.equal(width, '390px', 'the canvas stays 390 px wide');
    } finally {
      await page.context().close();
    }
  },

  async "after Move up the moved part stays selected, so Move down puts it back"({ h, expect }) {
    const { site, page, editor, canvas } = await dentalInEditor(h, expect);
    try {
      await selectSection(canvas, 1);
      expect.ok(await until(async () => (await barButton(editor, canvas, 'Move up')) !== null, 10_000), 'the second section has Move up');
      await (await barButton(editor, canvas, 'Move up'))?.click();
      expect.ok(await until(async () => (await sectionsSaved(h, expect, site))[0]?.[0] === BOOK, 15_000), 'Move up saves the section first');
      await page.waitForTimeout(1_000);
      const up = await barButton(editor, canvas, 'Move up');
      const down = await barButton(editor, canvas, 'Move down');
      const state = { up: up ? await up.isEnabled() : null, down: down ? await down.isEnabled() : null };
      expect.equal(state, { up: false, down: true }, `the moved section, now first, stays selected: Move up off, Move down on (the bar has Move up ${String(state.up)}, Move down ${String(state.down)}; saved: ${JSON.stringify(await sectionsSaved(h, expect, site))})`);
    } finally {
      await page.context().close();
    }
  },

  async "in the app's dark mode the canvas keeps the page's own background; a colour setting offers the Site's colours and picking one changes the part"({ h, expect }) {
    const { site, page, editor, canvas } = await dentalInEditor(h, expect);
    try {
      await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { classList: { add(c: string): void } } } }).document.documentElement.classList.add('dark'));
      const dark = await until(async () => ((await editor.locator('html').getAttribute('class')) ?? '').includes('ed-dark'), 5_000);
      expect.ok(dark, "the editor follows the app's dark mode");
      const background = () => canvas.locator('body').evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string } }).getComputedStyle(el).backgroundColor);
      await page.waitForTimeout(500);
      expect.equal(await background(), rgb(PAGE_BACKGROUND), "the canvas body keeps the page's own background");
      const shownHeading = canvas.getByRole('heading', { name: INTRO });
      await shownHeading.click();
      const styles = editor.locator('.ed-tabs button', { hasText: 'Styles' });
      expect.ok(await shows(styles, 10_000), "the heading's settings have a Styles tab");
      await styles.click();
      const swatch = editor.locator('button.ed-swatch[aria-label="Main colour"]').first();
      expect.ok(await shows(swatch, 10_000), `the heading's colour setting offers the Site's main colour (the editor shows: ${(await words(editor, 800)).slice(0, 500)})`);
      const swatchColour = await swatch.evaluate((el) => (el as unknown as { style: { background: string } }).style.background);
      expect.ok(swatchColour.includes(rgb(PRIMARY)) || swatchColour.toLowerCase().includes(PRIMARY), `the swatch is the Site's main colour (${swatchColour})`);
      await swatch.click();
      const colour = () => shownHeading.evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { color: string } }).getComputedStyle(el).color);
      expect.ok(await until(async () => (await colour()) === rgb(PRIMARY), 10_000), `the heading on the canvas turns the main colour (${await colour()})`);
      const saved = async () => {
        const p = await getProject(h, expect, site.id, ADMIN);
        const doc = p.pages.find((x) => x.id === firstPage(site).id)?.document as { body?: Component[] } | undefined;
        return (doc?.body?.[0]?.children?.[0]?.props as Record<string, unknown> | undefined)?.['colour'];
      };
      expect.ok(await until(async () => JSON.stringify(await saved()) === JSON.stringify({ token: 'colour.primary' }), 15_000), `and it saves as the Site's colour token (${JSON.stringify(await saved())})`);
    } finally {
      await page.context().close();
    }
  },
};

export default checks;
