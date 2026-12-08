// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { productSpan } from '../../tests/src/acceptance/timing.ts';
import * as C from '../contracts/contacts.ts';
import { calendar } from '../_support/calendars.ts';
import { usd } from '../_support/money.ts';
import { appPage, layers, openInEditor, shows, until, words } from './editor-browser.spec.ts';
import {
  ADMIN, BIRCH_ADMIN, KIM, MISSING, S, USER, VIEW_ONLY, acmeHome, asKim, bigBody, c, call, done, editorDriver, entryCount, firstPage, forbiddenEach, form, getProject, heading, loggedBy,
  offAppHost, open, openEditor, preview, project, publishForm, rest, sameRefusal, savePage, section, springSale, submissions, text, web, type Component, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get'];

export const uses: BindingFile['uses'] = {
  'sites.page.edit.ac1': [...BASE, 'sites.previews.create'],
  'sites.page.edit.ac2': BASE,
  'sites.page.edit.ac3': [...BASE, 'sites.editor.close'],
  'sites.page.edit.ac4': [...BASE, 'sites.files.read', 'contacts.list'],
  'sites.page.edit.ac5': [...BASE, 'sites.files.read'],
  'sites.page.edit.ac6': [...BASE, 'sites.previews.create'],
  'sites.page.edit.ac7': BASE,
  'sites.page.edit.ac8': [...BASE, 'sites.forms.create', 'sites.forms.update', 'sites.pages.update', 'sites.editor.open', 'sites.files.read', 'sites.forms.submit', 'sites.submissions.list', 'contacts.get'],
  'sites.page.edit.ac9': [...BASE, 'calendars.create', 'sites.pages.update', 'sites.editor.open', 'sites.files.read'],
  'sites.page.edit.ac10': [...BASE, 'sites.pages.update', 'sites.editor.open', 'sites.files.read'],
  'sites.page.edit.ac11': [...BASE, 'sites.pages.update', 'sites.editor.open', 'sites.files.read'],
  'sites.page.edit.ac12': [...BASE, 'sites.pages.update', 'sites.editor.open', 'sites.files.read'],
};

const LONG = 'Emergency plumbing across Manchester, Salford and Stockport, day and night';
const RENAMED = 'Plumbing you can trust, 24 hours a day';

type Frame = ReturnType<BrowserPage['frameLocator']>;

async function namedSections(h: Harness, expect: Expect): Promise<{ site: Project; version: number }> {
  const site = await acmeHome(h, expect, { who: ADMIN });
  const saved = await savePage(
    h,
    expect,
    site,
    firstPage(site).id,
    {
      document: web([
        section(heading('Plumbing you can trust'), text('Leaks, boilers and bathrooms across town.')),
        section(c('container', {}, [heading('Boilers, leaks and bathrooms'), text('Fixed by our own plumbers.')])),
        c('section', { id: 'contact-us' }, [text('Call us any time on 0161 496 0000.')]),
        section(heading(LONG)),
        section(text('Family run since 1998.')),
      ]),
    },
    ADMIN,
  );
  return { site, version: saved.project.version };
}

const outline = (editor: Frame) => editor.getByRole('complementary').filter({ hasText: 'Layers' });
const outlineRows = (editor: Frame): Promise<string[]> =>
  outline(editor)
    .locator('[data-puck-layer-tree-id] [class*="Layer-name"]')
    .evaluateAll((els) => els.map((e) => ((e as unknown as { textContent: string | null }).textContent ?? '').replace(/\s+/g, ' ').trim()));
const sectionRows = async (editor: Frame): Promise<string[]> => (await outlineRows(editor)).filter((t) => /^Section\b/.test(t));

function rowName(type: string, node: Component): string {
  const own = (p: Record<string, unknown>) => ['text', 'headline', 'title', 'heading'].map((k) => p[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  const first = (nodes: readonly Component[] | undefined): string | undefined => {
    for (const child of nodes ?? []) {
      const found = child.type === 'heading' ? own(child.props ?? {}) : first(child.children);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const props = node.props ?? {};
  const id = props['id'];
  const words = own(props) ?? first(node.children) ?? (typeof id === 'string' && !id.startsWith('pk-') ? id : undefined);
  return words === undefined ? type : `${type} · ${words.replace(/\s+/g, ' ').trim().slice(0, 48)}`;
}

async function savedNow(h: Harness, site: Project): Promise<{ version: number; body: Component[] }> {
  const read = await call(rest(h, ADMIN), S.ProjectGet, { id: site.id });
  if (!read.ok) throw new Error(`reading '${site.name}' failed: ${JSON.stringify(read).slice(0, 300)}`);
  const project = read.data as Project;
  return { version: project.version, body: (project.pages.find((p) => p.id === firstPage(site).id)?.document.body ?? []) as Component[] };
}
const savedVersion = async (h: Harness, site: Project) => (await savedNow(h, site)).version;
const savedBody = async (h: Harness, site: Project) => (await savedNow(h, site)).body;

type Poster = { postMessage(message: unknown, targetOrigin: string): void };

const PUBLISH_IT = 'Publish this form in Forms to take answers here.';

const PHONE_COLOUR = '#c0ffee';

export default {
  'sites.page.edit.ac1': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const page = firstPage(sale);
    const editor = await openEditor(h, expect, sale);
    expect.equal(editor.mode, 'edit', 'the editor opens for editing');
    offAppHost(h, expect, editor.url, 'the editor');
    const before = await entryCount(h, sale.id);
    const body = [section(heading('Spring sale', { breakpoints: { phone: { colour: PHONE_COLOUR } } }), ...page.document.body.flatMap((x) => (x.type === 'section' ? x.children ?? [] : [x])))];
    const saved = await done(expect, editorDriver(h, editor.token), S.PageUpdate, { projectId: sale.id, pageId: page.id, document: web(body) }, 'the editor saving the heading');
    expect.equal(saved.project.version, sale.version + 1, 'the change saves as a new version');
    expect.equal(await entryCount(h, sale.id), before + 1, 'one Activity log entry');
    await loggedBy(h, expect, sale.id, USER, 'the save');
    const html = (await open(h, (await preview(h, expect, sale)).url)).body.toLowerCase();
    expect.ok(html.includes(PHONE_COLOUR), 'the preview carries the colour');
    expect.ok(/@media[^{]*\{[^@]*#c0ffee/.test(html), 'only inside a rule for phone widths');
  },
  'sites.page.edit.ac2': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const page = firstPage(sale);
    await asKim(h, VIEW_ONLY, async (kim) => {
      const editor = await done(expect, kim, S.EditorOpen, { projectId: sale.id }, 'Kim opening the editor');
      expect.equal(editor.mode, 'read-only', 'it opens read-only');
      forbiddenEach(expect, await call(editorDriver(h, editor.token), S.PageUpdate, { projectId: sale.id, pageId: page.id, document: web([section(heading('Kim was here'))]) }), 'saving through the editor');
      forbiddenEach(expect, await call(kim, S.PageUpdate, { projectId: sale.id, pageId: page.id, document: web([section(heading('Kim was here'))]) }), 'saving over REST');
    });
    expect.equal((await getProject(h, expect, sale.id)).version, sale.version, 'nothing changes');
  },
  'sites.page.edit.ac3': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const page = firstPage(sale);
    const kims = await openEditor(h, expect, sale, KIM, page.id);
    expect.equal(kims.mode, 'edit', 'Kim edits page 1');
    await done(expect, editorDriver(h, kims.token), S.PageUpdate, { projectId: sale.id, pageId: page.id, document: web([section(heading("Kim's headline"))]) }, 'Kim saving');
    const sams = await openEditor(h, expect, sale, USER, page.id);
    expect.equal(sams.mode, 'read-only', 'Sam gets a read-only view');
    expect.equal(sams.lockedBy?.name, KIM, 'Sam sees that Kim is editing');
    const outcome = await call(editorDriver(h, sams.token), S.PageUpdate, { projectId: sale.id, pageId: page.id, document: web([section(heading("Sam's headline"))]) });
    expect.ok(!outcome.ok, `Sam's save is refused while Kim edits, got ${JSON.stringify(outcome).slice(0, 200)}`);
    const now = await getProject(h, expect, sale.id);
    expect.ok(JSON.stringify(now.pages[0]?.document).includes("Kim's headline"), "nothing of Kim's work is overwritten");
    await done(expect, rest(h, KIM), S.EditorClose, { token: kims.token }, 'Kim leaving the page');
    expect.equal((await openEditor(h, expect, sale, USER, page.id)).mode, 'edit', 'Sam may edit once Kim leaves');
  },
  'sites.page.edit.ac4': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const other = await project(h, expect, 'website', 'Another project');
    const editor = await openEditor(h, expect, sale);
    const token = editorDriver(h, editor.token);
    expect.done(await call(token, S.FilesRead, { projectId: sale.id }), "the token reads 'Spring sale'");
    const theirs = await call(token, S.FilesRead, { projectId: other.id });
    expect.ok(!theirs.ok, `reading another project with the token is refused, got ${JSON.stringify(theirs).slice(0, 200)}`);
    const app = await call(token, C.ContactList, { limit: 1 });
    expect.ok(!app.ok, `calling the app's own API with the token is refused, got ${JSON.stringify(app).slice(0, 200)}`);
    const life = (Date.parse(editor.expiresAt) - h.clock.now()) / 1000;
    expect.ok(life > 0 && life <= S.EDITOR_TOKEN_MAX_SECONDS, `the token expires within the hour (${life}s)`);
  },
  'sites.page.edit.ac5': async ({ h, expect }) => {
    const site = await project(h, expect, 'website', 'Big page');
    await savePage(h, expect, site, firstPage(site).id, { document: web(bigBody(300)) });
    const { value: loaded, ms } = await productSpan(h, async () => {
      const editor = await openEditor(h, expect, site);
      const read = await done(expect, editorDriver(h, editor.token), S.FilesRead, { projectId: site.id }, 'the editor loading the page');
      return { parts: editor.parts.length, files: read.files.length };
    });
    expect.ok(loaded.parts >= 300 && loaded.files > 0, `the editor has all 300 parts (${loaded.parts})`);
    expect.ok(ms <= 2000, `it is ready to edit within 2 seconds (took ${ms} ms)`);
  },
  'sites.page.edit.ac6': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    await savePage(h, expect, sale, firstPage(sale).id, {
      document: web([section(heading('Everyone sees this')), c('section', { visibleWhen: { query: { utm_source: 'ads' } } }, [text('Ads visitors only')])]),
    });
    const link = (await preview(h, expect, sale)).url;
    const withIt = await open(h, `${link}${link.includes('?') ? '&' : '?'}utm_source=ads`);
    const without = await open(h, link);
    expect.ok(withIt.body.includes('Ads visitors only'), 'the section shows with utm_source=ads');
    expect.ok(without.body.includes('Everyone sees this') && !without.body.includes('Ads visitors only'), 'and not without it');
  },
  'sites.page.edit.ac7': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, S.EditorOpen, { projectId: sale.id });
    sameRefusal(expect, theirs, await call(birch, S.EditorOpen, { projectId: MISSING }), "the Admin of Birch opening Acme's 'Spring sale' in the editor");
    expect.ok(!JSON.stringify(theirs).includes('token'), 'no editor token is issued');
  },
  'sites.page.edit.ac8': async ({ h, expect }) => {
    const donate = await form(h, expect, 'Donate', [
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      { key: 'gift', label: 'Your gift', type: 'payment', payment: { donation: { minimum: usd(5) } } },
    ], {}, ADMIN);
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }], {}, ADMIN), ADMIN);
    const site = await acmeHome(h, expect, { who: ADMIN });
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading('Support our bakery school')), c('form', { formId: donate.id }), c('form', { formId: quote.id })]) }, ADMIN);
    const { page, at } = await appPage(h, ADMIN);
    const sends: { status: number; body: string }[] = [];
    await page.context().route(
      (url) => url.protocol === 'https:' && url.pathname === '/sites/forms/submit',
      async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const headers = new Headers(await request.allHeaders());
        headers.set('host', url.host);
        const body = request.postDataBuffer();
        const answer = await h.api.fetch(new Request(url.href, { method: request.method(), headers, ...(body === null ? {} : { body }) }));
        const bytes = Buffer.from(await answer.arrayBuffer());
        if (request.method() === 'POST') sends.push({ status: answer.status, body: bytes.toString('utf8').slice(0, 300) });
        const kept: Record<string, string> = {};
        answer.headers.forEach((value, key) => {
          if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) kept[key] = value;
        });
        await route.fulfill({ status: answer.status, headers: kept, body: bytes }).catch(() => undefined);
      },
    );
    try {
      const { editor, status } = await openInEditor(expect, page, at, site, h);
      expect.equal(status, 'Saved', `the editor has read the page and is ready to edit (it shows: ${await words(editor)})`);
      const canvas = await layers(expect, editor);
      const donating = canvas.frameLocator(`iframe[title="Form"][src*="${donate.id}"]`);
      expect.ok(await shows(donating.getByText(PUBLISH_IT), 60_000), `the canvas shows 'Donate' saying '${PUBLISH_IT}' (it shows: ${await words(donating)}; the canvas shows: ${await words(canvas)})`);
      const quoting = canvas.frameLocator(`iframe[title="Form"][src*="${quote.id}"]`);
      const field = quoting.locator('[name="email"]');
      expect.ok(await shows(field, 60_000), `the canvas shows 'Quote request' with its fields (it shows: ${await words(quoting)})`);
      const email = `ann.baker.${Date.now().toString(36)}@example.com`;
      await field.fill(email);
      await quoting.locator('form[data-form]').evaluate((f) => (f as unknown as { requestSubmit(): void }).requestSubmit());
      const reached = await until(async () => sends.length > 0, 30_000);
      const said = await words(quoting);
      expect.ok(!/Sending is off/i.test(said), `the form on the canvas is not told sending is off (it says: ${said})`);
      expect.ok(reached && sends[0]?.status === 200, `sent from the canvas, it sends (sites.forms.submit answered: ${JSON.stringify(sends[0] ?? 'nothing')}; the form says: ${said})`);
      const saved = (await submissions(h, expect, quote.id, ADMIN)).submissions.find((x) => x.answers['email'] === email);
      expect.ok(saved !== undefined && saved.contactId !== null, `its answers are saved, linked to a Contact (${JSON.stringify(saved ?? null).slice(0, 300)})`);
      expect.equal((await done(expect, rest(h, ADMIN), C.ContactGet, { id: saved?.contactId ?? '' }, 'reading the Contact')).email, email, 'a Contact with the email typed');
    } finally {
      await page.context().close();
    }
  },

  'sites.page.edit.ac9': async ({ h, expect }) => {
    const tasting = await calendar(h, expect, `Tasting session ${Date.now().toString(36)}`);
    const booking = /^https?:\/\//.test(tasting.link) ? tasting.link : `https://${h.world.brand('Harbor Digital').host}${tasting.link}`;
    const site = await acmeHome(h, expect, { who: ADMIN });
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading('Book a tasting'), c('calendar', { link: booking }))]) }, ADMIN);
    const { page, at } = await appPage(h, ADMIN);
    try {
      const { editor, status } = await openInEditor(expect, page, at, site, h);
      expect.equal(status, 'Saved', `the editor has read the page and is ready to edit (it shows: ${await words(editor)})`);
      const canvas = await layers(expect, editor);
      const element = canvas.locator('iframe[title="Book a time"]');
      const inside = canvas.frameLocator('iframe[title="Book a time"]');
      expect.ok(await shows(element, 30_000, 'attached'), `the canvas holds the booking page's frame (the canvas shows: ${await words(canvas)})`);
      await element.scrollIntoViewIfNeeded().catch(() => undefined);
      const drawn = await shows(inside.getByTestId('booking-calendar-name').filter({ hasText: tasting.name }), 150_000);
      const frames = page.frames().map((f) => f.url()).filter((u) => u.includes('/book/'));
      expect.ok(drawn, `the canvas draws the booking page of '${tasting.name}' (it shows: ${await words(inside)}; the frame points at ${await element.getAttribute('src')}; booking frames loaded: ${frames.join(', ') || 'none'}; the canvas shows: ${await words(canvas)})`);
      const loaded = await shows(inside.locator('[role="grid"][aria-busy="false"]'), 30_000);
      expect.ok(loaded, 'the booking calendar has loaded its available times');
      const frameHeight = () => element.evaluate((el) => (el as unknown as { offsetHeight: number }).offsetHeight);
      const pageHeight = () => inside.getByTestId('booking-page').evaluate((el) => Math.ceil((el as unknown as { getBoundingClientRect(): { height: number } }).getBoundingClientRect().height));
      let [shown, own] = [0, 0];
      const fits = await until(async () => {
        [shown, own] = [await frameHeight(), await pageHeight()];
        return Math.abs(shown - own) <= 1;
      }, 30_000);
      expect.ok(fits, `the frame takes the booking page's own height, leaving no empty block (the frame is ${shown}px, the booking page ${own}px)`);
      const framed = page.frames().find((f) => f.url().includes(new URL(booking).pathname));
      expect.ok(framed !== undefined, `the booking page's frame is found (frames: ${page.frames().map((f) => f.url()).join(', ')})`);
      await element.evaluate((el) => (el as unknown as { ownerDocument: { defaultView: Poster | null } }).ownerDocument.defaultView?.postMessage({ type: 'ps-height', height: 1234 }, '*'));
      await framed?.evaluate(() => {
        for (const height of ['2000', -40, Number.POSITIVE_INFINITY, null]) (globalThis as unknown as { parent: Poster }).parent.postMessage({ type: 'ps-height', height }, '*');
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect.equal(await frameHeight(), shown, "a height from another window, or one that is no positive number, changes nothing");
      await framed?.evaluate(() => (globalThis as unknown as { parent: Poster }).parent.postMessage({ type: 'ps-height', height: 999_999 }, '*'));
      expect.ok(await until(async () => (await frameHeight()) === 5000, 10_000), `a height past 5000 from the frame's own window is held at 5000 (the frame is ${await frameHeight()}px)`);
    } finally {
      await page.context().close();
    }
  },
  'sites.page.edit.ac10': async ({ h, expect }) => {
    const { site } = await namedSections(h, expect);
    const { page, at } = await appPage(h, ADMIN);
    try {
      const { editor, status } = await openInEditor(expect, page, at, site, h);
      expect.equal(status, 'Saved', `the editor has read the page and is ready to edit (it shows: ${await words(editor)})`);
      await layers(expect, editor);
      const want = ['Section · Plumbing you can trust', 'Section · Boilers, leaks and bathrooms', 'Section · contact-us', `Section · ${LONG.slice(0, 48)}`, 'Section'];
      let rows: string[] = [];
      const named = await until(async () => JSON.stringify((rows = await sectionRows(editor))) === JSON.stringify(want), 20_000);
      expect.ok(named, `the sections' rows read ${JSON.stringify(want)} (they read ${JSON.stringify(rows)}; every row: ${JSON.stringify(await outlineRows(editor))})`);
    } finally {
      await page.context().close();
    }
  },

  'sites.page.edit.ac11': async ({ h, expect }) => {
    const { site, version } = await namedSections(h, expect);
    const { page, at } = await appPage(h, ADMIN);
    try {
      const { editor, status } = await openInEditor(expect, page, at, site, h);
      expect.equal(status, 'Saved', `the editor has read the page and is ready to edit (it shows: ${await words(editor)})`);
      const canvas = await layers(expect, editor);
      expect.ok(await until(async () => (await sectionRows(editor))[0] === 'Section · Plumbing you can trust', 20_000), `the first section's row is named after its heading (the rows read ${JSON.stringify(await sectionRows(editor))})`);
      const firstHeading = canvas.getByRole('heading', { name: 'Plumbing you can trust', exact: true });
      expect.ok(await shows(firstHeading, 30_000), `the canvas shows the heading (it shows: ${await words(canvas)})`);
      await firstHeading.click();
      const field = editor.locator('input[name="text"]');
      expect.ok(await shows(field, 15_000), `selecting the heading shows its Text field (the editor shows: ${await words(editor)})`);
      await field.fill(RENAMED);
      const want = [`Section · ${RENAMED}`, 'Section · Boilers, leaks and bathrooms', 'Section · contact-us', `Section · ${LONG.slice(0, 48)}`, 'Section'];
      let rows: string[] = [];
      const followed = await until(async () => JSON.stringify((rows = await sectionRows(editor))) === JSON.stringify(want), 20_000);
      expect.ok(followed, `the section's row takes the new words and the others keep theirs: ${JSON.stringify(want)} (they read ${JSON.stringify(rows)})`);
      expect.ok(await until(async () => (await savedVersion(h, site)) === version + 1, 30_000), 'the change saves as the next version');
    } finally {
      await page.context().close();
    }
  },

  'sites.page.edit.ac12': async ({ h, expect }) => {
    const { site, version } = await namedSections(h, expect);
    const { page, at } = await appPage(h, ADMIN);
    try {
      const { editor, status } = await openInEditor(expect, page, at, site, h);
      expect.equal(status, 'Saved', `the editor has read the page and is ready to edit (it shows: ${await words(editor)})`);
      const canvas = await layers(expect, editor);
      expect.ok(await until(async () => (await sectionRows(editor)).length === 5, 20_000), `the outline lists five sections (it reads ${JSON.stringify(await sectionRows(editor))})`);
      await outline(editor).locator('[class*="Layer-name"]', { hasText: 'Section · Boilers, leaks and bathrooms' }).first().click();
      let duplicate = canvas.getByTitle('Duplicate', { exact: true }).first();
      if (!(await shows(duplicate, 10_000))) duplicate = editor.getByTitle('Duplicate', { exact: true }).first();
      expect.ok(await shows(duplicate, 5_000), `picking the section offers Duplicate (the editor shows: ${await words(editor)})`);
      await duplicate.click();
      expect.ok(await until(async () => (await savedVersion(h, site)) === version + 1, 30_000), `the copy saves as the next version (the website is at ${await savedVersion(h, site)}, from ${version})`);
      const body = await savedBody(h, site);
      const want = body.filter((n) => n.type === 'section').map((n) => rowName('Section', n));
      expect.equal(want.length, 6, `the page now holds six sections (${JSON.stringify(want)})`);
      let rows: string[] = [];
      const named = await until(async () => JSON.stringify((rows = await sectionRows(editor))) === JSON.stringify(want), 20_000);
      expect.ok(named, `every section's row reads its own section's name, the copy's and those after it included: ${JSON.stringify(want)} (they read ${JSON.stringify(rows)})`);
    } finally {
      await page.context().close();
    }
  },
} satisfies Bindings;
