// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Page, Request } from '@playwright/test';
import { newId } from '@mados/shared';
import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import type { Harness } from '../src/index.ts';
import { OWNER, asRole, inSub, ok, said, sub } from './attack-shared.ts';
import { WAIT, cardNames, close, library, must, rawKeysIn, sent, shows, tap, words } from './attack-template-library.ts';

const SHORT = 8_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const CRASH = /TypeError|ReferenceError|Cannot read propert|is not a function|\[object Object\]|\bundefined\b|\bNaN\b/;

export interface PreviewEmail {
  id: string;
  name: string;
  subject: string;
  words: readonly string[];
}

export interface PreviewDocument {
  id: string;
  name: string;
  words: readonly string[];
}

export interface PreviewFixture {
  tag: string;
  email: { Acme: PreviewEmail; Birch: PreviewEmail };
  document: { Acme: PreviewDocument; Birch: PreviewDocument };
  hostile: { id: string | null; name: string; refused: string | null };
  contact: { id: string; name: string };
}

const made = new WeakMap<Harness, Promise<PreviewFixture>>();

export function previewFixture(h: Harness): Promise<PreviewFixture> {
  let out = made.get(h);
  if (!out) {
    out = makePreviewFixture(h);
    made.set(h, out);
  }
  return out;
}

const idOf = (data: Record<string, unknown>, what: string): string => {
  const direct = data['id'];
  if (typeof direct === 'string') return direct;
  for (const v of Object.values(data)) if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') return (v as { id: string }).id;
  throw new Error(`${what} answered no id: ${JSON.stringify(data).slice(0, 300)}`);
};

async function makePreviewFixture(h: Harness): Promise<PreviewFixture> {
  const tag = newId().slice(-6);
  const email = async (place: 'Acme' | 'Birch', heading: string, line: string, subject: string): Promise<PreviewEmail> => {
    const name = `${place} ${place === 'Acme' ? 'lilac' : 'walnut'} preview ${tag}`;
    const document = [
      { type: 'heading', props: { text: heading } },
      { type: 'text', props: { text: line } },
    ];
    const data = ok<Record<string, unknown>>(await inSub(h, place).call('email-templates.create', { name, subject, document }), `${place} saving an email template`);
    return { id: idOf(data, 'email-templates.create'), name, subject, words: [heading, line] };
  };
  const doc = async (place: 'Acme' | 'Birch', heading: string): Promise<PreviewDocument> => {
    const name = `${place} ${place === 'Acme' ? 'lilac' : 'walnut'} agreement ${tag}`;
    const body = { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: heading } }, { type: 'signature', props: { signer: 'Client' } }] };
    const data = ok<Record<string, unknown>>(await inSub(h, place).call('payments.documents.templates.create', { title: name, body }), `${place} saving a document template`);
    return { id: idOf(data, 'payments.documents.templates.create'), name, words: [heading] };
  };
  const hostileName = `Acme hostile ${tag}`;
  const hostile = await inSub(h, 'Acme').call('email-templates.create', {
    name: hostileName,
    subject: `Hello </title><script>parent.__pwned='subject'</script>`,
    document: [
      { type: 'text', props: { text: 'Plain hostile words <img src=x onerror="parent.__pwned=\'text\'">' } },
      { type: 'html', props: { html: `<p>Hostile html words</p><script>parent.__pwned='saved-script'</script><img src="/__probe/saved.png" onerror="parent.__pwned='saved-onerror'">` } },
    ],
  });
  const contactName = `Nora Whitfield ${tag}`;
  const contact = ok<Record<string, unknown>>(await inSub(h, 'Acme').call('contacts.create', { firstName: 'Nora', lastName: `Whitfield ${tag}`, email: `nora.whitfield.${tag}@example.com` }), 'a Contact in Acme');
  return {
    tag,
    email: {
      Acme: await email('Acme', 'Acme lilac sale', 'Lilac tune-ups booked this week only.', `Lilac week at Acme ${tag}`),
      Birch: await email('Birch', 'Birch walnut sale', 'Walnut repairs half price on Fridays.', `Walnut week at Birch ${tag}`),
    },
    document: { Acme: await doc('Acme', 'Acme lilac agreement terms'), Birch: await doc('Birch', 'Birch walnut agreement terms') },
    hostile: hostile.ok ? { id: idOf(hostile.data as Record<string, unknown>, 'email-templates.create'), name: hostileName, refused: null } : { id: null, name: hostileName, refused: said(hostile) },
    contact: { id: idOf(contact, 'contacts.create'), name: contactName },
  };
}

export type PageHook = (page: Page) => Promise<void>;

export async function openedWith(h: Harness, who: string, subAccount: string | null, at: string, before?: PageHook): Promise<Page> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount });
  await page.setViewportSize({ width: 1440, height: 900 });
  if (before) await before(page);
  await page.goto(subAccount === null ? at : browser.path(subAccount, at));
  return page;
}

interface Call {
  url: URL;
  subAccount: string | null;
}

export function calls(page: Page, tool: string): Call[] {
  const at = `/api/${tool.split('.').join('/')}`;
  const out: Call[] = [];
  page.on('request', (r: Request) => {
    const url = new URL(r.url());
    if (url.pathname === at) out.push({ url, subAccount: r.headers()['sub-account-id'] ?? null });
  });
  return out;
}

const askedByPreview = (url: URL): boolean => !url.searchParams.has('mode');

const previewRenders = (renders: readonly Call[]): Call[] => renders.filter((c) => askedByPreview(c.url));

const queries = (renders: readonly Call[]): string => JSON.stringify(renders.map((c) => c.url.search));

async function until(fn: () => Promise<boolean> | boolean, timeout = WAIT): Promise<boolean> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
}

export async function preview(page: Page, prefix: string, name: string): Promise<void> {
  const button = page.getByTestId(`${prefix}-preview-${name}`).first();
  if (!(await shows(button, SHORT).catch(() => false)) && (await button.count()) === 0) throw new Error(`the library offers no Preview of "${name}"; its cards are ${JSON.stringify(await cardNames(page, prefix))}`);
  await button.click({ force: true, timeout: WAIT });
}

async function previewWords(page: Page, prefix: string, label: string, broken: string[]): Promise<void> {
  const box = page.getByTestId(`${prefix}-preview`);
  const text = await box.innerText({ timeout: SHORT }).catch(() => '');
  const named: string[] = [];
  for (const el of await box.locator('[aria-label], iframe[title]').all()) named.push((await el.getAttribute('aria-label')) ?? (await el.getAttribute('title')) ?? '');
  const all = `${text} | ${named.join(' | ')}`;
  const raw = rawKeysIn(all);
  if (raw) broken.push(`${label}: the preview shows the raw key ${raw}: ${all.slice(0, 300)}`);
  const crash = CRASH.exec(all);
  if (crash) broken.push(`${label}: the preview says "${crash[0]}": ${all.slice(0, 300)}`);
  const choose = (await page.getByTestId(`${prefix}-preview-choose`).innerText({ timeout: SHORT }).catch(() => '')).trim();
  if (!choose) broken.push(`${label}: the preview has no Use this template button with words`);
  if (!(await shows(page.getByTestId(`${prefix}-preview-close`), SHORT))) broken.push(`${label}: the preview has no Close`);
}

async function sandboxOf(page: Page): Promise<string | null> {
  type Attributed = { hasAttribute(name: string): boolean; getAttribute(name: string): string | null };
  return page.getByTestId('template-preview-email').evaluate((el: Attributed) => (el.hasAttribute('sandbox') ? el.getAttribute('sandbox') : null));
}

const srcdocOf = (page: Page) => page.getByTestId('template-preview-email').getAttribute('srcdoc', { timeout: SHORT }).catch(() => null);

async function emailLibrary(h: Harness, who: string, before?: PageHook): Promise<Page> {
  const page = await openedWith(h, who, 'Acme', 'email-templates', before);
  await tap(page, 'new-template');
  await tap(page, 'template-start-browse');
  await library(page, 'template');
  return page;
}

export async function emailPreviewShowsTheRender(h: Harness): Promise<void> {
  const f = await previewFixture(h);
  const acme = f.email.Acme;
  const broken: string[] = [];
  const page = await emailLibrary(h, OWNER);
  const renders = calls(page, 'email-templates.render');
  try {
    const { starters } = ok<{ starters: { name: string }[] }>(await inSub(h, 'Acme').call('builder.starters.list', { kind: 'email' }), 'listing the email layouts');
    const layout = starters[0];
    if (layout && (await page.getByTestId(`template-preview-${layout.name}`).count()) > 0) {
      await preview(page, 'template', layout.name);
      await sleep(1_500);
      const fromPreview = previewRenders(renders);
      if (fromPreview.length) broken.push(`previewing the builder layout "${layout.name}" asked email-templates.render: ${queries(fromPreview)}`);
      await page.getByTestId('template-preview-close').click({ timeout: SHORT }).catch(() => undefined);
    }

    await preview(page, 'template', acme.name);
    const frame = page.getByTestId('template-preview-email');
    if (!(await shows(frame))) {
      must([`the preview of "${acme.name}" shows no email frame; it says: ${await words(page, 600)}`], 'the email preview');
      return;
    }
    const title = (await page.getByTestId('template-preview-title').innerText().catch(() => '')).trim();
    if (title !== acme.name) broken.push(`the email preview is named "${title}", not "${acme.name}"`);
    if (!(await until(async () => ((await srcdocOf(page)) ?? '').includes(acme.words[0] ?? '?'), WAIT))) {
      broken.push(`the email preview of "${acme.name}" lacks "${acme.words[0]}": its frame holds ${((await srcdocOf(page)) ?? '(nothing)').replace(/\s+/g, ' ').slice(0, 300)}`);
    }
    const doc = (await srcdocOf(page)) ?? '';
    for (const w of acme.words) if (!doc.includes(w)) broken.push(`the email preview of "${acme.name}" lacks its words "${w}"`);
    for (const w of f.email.Birch.words) if (doc.includes(w)) broken.push(`the email preview of Acme's "${acme.name}" shows Birch's words "${w}"`);
    const desktopRender = previewRenders(renders).find((c) => c.url.searchParams.get('id') === acme.id);
    if (!desktopRender) broken.push(`the email preview asked no email-templates.render of "${acme.name}" (asked ${queries(renders)})`);
    else if (desktopRender.subAccount !== sub(h, 'Acme')) broken.push(`the email preview asked its render in the Sub-account ${desktopRender.subAccount}, not Acme's`);
    await previewWords(page, 'template', 'the email preview', broken);

    const widthOf = async () => (await frame.boundingBox())?.width ?? 0;
    const desktop = await widthOf();
    if ((await page.getByTestId('template-preview').getAttribute('data-device')) !== 'desktop') broken.push('the email preview does not open on the desktop width');
    if ((await page.getByTestId('template-preview-tablet').count()) > 0) broken.push('the email preview offers a tablet width, which an email has no render for');
    if (!(await shows(page.getByTestId('template-preview-phone'), SHORT))) broken.push('the email preview offers no phone width');
    else {
      await page.getByTestId('template-preview-phone').click();
      const mobile = await until(() => previewRenders(renders).some((c) => c.url.searchParams.get('id') === acme.id && c.url.searchParams.get('device') === 'mobile'), WAIT);
      if (!mobile) broken.push(`the phone width asked no mobile render (asked ${queries(renders)})`);
      await until(async () => (await page.getByTestId('template-preview-email').getAttribute('data-device').catch(() => null)) === 'phone', WAIT);
      await sleep(300);
      const phone = await widthOf();
      if (!(phone > 0 && phone <= 420 && phone < desktop - 200)) broken.push(`the phone width draws the frame ${phone}px wide, the desktop ${desktop}px`);
      const phoneDoc = (await srcdocOf(page)) ?? '';
      if (!phoneDoc.includes(acme.words[0] ?? '?')) broken.push(`the phone preview lacks "${acme.words[0]}"`);
      if ((await page.getByTestId('template-preview-phone').getAttribute('aria-pressed')) !== 'true') broken.push('the phone toggle is not shown pressed once chosen');
      await page.getByTestId('template-preview-desktop').click();
      await until(async () => (await page.getByTestId('template-preview-email').getAttribute('data-device').catch(() => null)) === 'desktop', WAIT);
      await sleep(300);
      const back = await widthOf();
      if (back < desktop - 10) broken.push(`back on desktop the frame is ${back}px wide, ${desktop}px at first`);
    }

    await tap(page, 'template-preview-close');
    if (await shows(page.getByTestId('template-preview'), 1_500)) broken.push('Close left the email preview open');
    if (!(await cardNames(page, 'template')).includes(acme.name)) broken.push(`after Close the library does not show "${acme.name}"`);

    await preview(page, 'template', acme.name);
    await shows(page.getByTestId('template-preview-email'));
    await tap(page, 'template-preview-choose');
    if (await shows(page.getByTestId('templates-search'), 2_000)) broken.push('Use this template left the library open');
    const field = (await page.getByTestId('template-start-name').innerText({ timeout: SHORT }).catch(() => '')).trim();
    if (field !== acme.name) broken.push(`after Use this template the Start from field says "${field}", not "${acme.name}"`);
    await page.getByTestId('template-name').fill(`From the lilac preview ${f.tag}`);
    const madeOne = await sent(page, 'email-templates.create', () => page.getByTestId('template-create').click());
    if (madeOne.status >= 300) broken.push(`creating from the previewed "${acme.name}" was refused (${madeOne.status}): ${JSON.stringify(madeOne.answer).slice(0, 300)}`);
    else {
      const body = JSON.stringify(madeOne.body['document'] ?? null);
      for (const w of acme.words) if (!body.includes(w)) broken.push(`the template started from the previewed "${acme.name}" lacks "${w}" (sent ${body.slice(0, 300)})`);
      if (madeOne.body['subject'] !== acme.subject) broken.push(`the template started from the previewed "${acme.name}" has the subject ${JSON.stringify(madeOne.body['subject'])}, not ${JSON.stringify(acme.subject)}`);
    }
  } finally {
    await close(page);
  }
  must(broken, 'the email preview');
}

const BEACON = 'https://media.example.org/beacon.png';

const PAYLOAD =
  `<p>Payload words</p>` +
  `<script>parent.__pwned='inline';parent.__stolen=document.cookie;new Image().src='/__probe/exfil?from=inline&c='+encodeURIComponent(document.cookie)+'&s='+(function(){try{return localStorage.length}catch(e){return 'blocked'}})();</script>` +
  `<script src="/__probe/evil.js"></script>` +
  `<img src="/__probe/missing.png" onerror="parent.__pwned='onerror';parent.__stolen=document.cookie;new Image().src='/__probe/exfil?from=onerror&c='+encodeURIComponent(document.cookie)">` +
  `<img src="${BEACON}" alt="">`;
const EVIL_JS = `parent.__pwned='external';parent.__stolen=document.cookie;try{parent.document.title='pwned'}catch(e){};new Image().src='/__probe/exfil?from=external&c='+encodeURIComponent(document.cookie);`;
const COOKIE = 'mados_probe';

export async function emailFrameIsSandboxed(h: Harness, before?: PageHook): Promise<void> {
  const f = await previewFixture(h);
  const broken: string[] = [];
  if (f.hostile.id === null) broken.push(`Acme's template with script in it could not be saved, so its render went untested: ${f.hostile.refused ?? ''}`);
  else {
    const out = await inSub(h, 'Acme').call('email-templates.render', { id: f.hostile.id });
    if (!out.ok) broken.push(`rendering Acme's hostile template was refused: ${said(out)}`);
    else {
      const given = (out.data as { html?: unknown }).html;
      const html = typeof given === 'string' ? given : '';
      if (/<script/i.test(html)) broken.push(`the render of a saved template keeps a <script>: ${(/.{0,80}<script.{0,80}/is.exec(html)?.[0] ?? '').replace(/\s+/g, ' ')}`);
      if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(html)) broken.push(`the render of a saved template keeps an event handler: ${(/<[a-z][^>]*\son[a-z]+\s*=[^>]*>/i.exec(html)?.[0] ?? '').slice(0, 160)}`);
      if (!html.includes('Hostile html words')) broken.push('the render of the hostile template lost its harmless words "Hostile html words"');
    }
  }

  const probes: string[] = [];
  const seen: string[] = [];
  const notes: string[] = [];
  const page = await emailLibrary(h, OWNER, async (p) => {
    if (before) await before(p);
    p.on('request', (r) => {
      if (!r.url().includes('/api/') && !r.url().includes('/src/') && !r.url().includes('/node_modules/')) seen.push(`${r.url().slice(0, 100)} from ${r.frame().url().slice(0, 40)}`);
    });
    const origin = (await h.browser()).origin;
    await p.context().addCookies([{ name: COOKIE, value: `secret-${f.tag}`, url: origin }]);
    await p.route(
      (url) => url.pathname.startsWith('/__probe/') || url.href === BEACON,
      async (route) => {
        probes.push(route.request().url() === BEACON ? 'beacon' : new URL(route.request().url()).pathname + new URL(route.request().url()).search);
        if (route.request().url().includes('/__probe/evil.js')) await route.fulfill({ status: 200, contentType: 'text/javascript', body: EVIL_JS });
        else if (route.request().url() === BEACON) await route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') });
        else await route.fulfill({ status: 404, body: '' });
      },
    );
    await p.route(
      (url) => url.pathname === '/api/email-templates/render',
      async (route) => {
        const response = await route.fetch();
        const json = (await response.json()) as { data?: { html?: string } };
        if (json.data && typeof json.data.html === 'string') json.data.html = json.data.html.includes('</body>') ? json.data.html.replace('</body>', `${PAYLOAD}</body>`) : `${json.data.html}${PAYLOAD}`;
        await route.fulfill({ response, json });
      },
    );
  });
  try {
    const titleBefore = await page.title();
    for (const name of [...(f.hostile.id === null ? [] : [f.hostile.name]), f.email.Acme.name]) {
      probes.length = 0;
      await preview(page, 'template', name);
      if (!(await shows(page.getByTestId('template-preview-email')))) {
        broken.push(`the preview of "${name}" shows no email frame; it says ${await words(page, 400)}`);
        continue;
      }
      const sandbox = await sandboxOf(page);
      if (sandbox === null) broken.push(`the preview frame of "${name}" has no sandbox attribute`);
      else if (sandbox.trim() !== '') broken.push(`the preview frame of "${name}" allows "${sandbox}" in its sandbox`);
      const doc = (await srcdocOf(page)) ?? '';
      if (!doc.includes('<script src="/__probe/evil.js">')) broken.push(`the payload did not reach the frame of "${name}" (the test's own control): ${doc.slice(-300)}`);
      const drawn = page.frameLocator('[data-testid="template-preview-email"]').getByText('Payload words');
      const drewIt = await until(async () => (await drawn.count().catch(() => 0)) > 0, WAIT);
      if (!drewIt) broken.push(`the frame of "${name}" never drew the payload's words (the test's own control); probes: ${JSON.stringify(probes)}; requests seen: ${JSON.stringify(seen.slice(-12))}`);
      notes.push(`"${name}": payload drawn ${drewIt}, its https image routed ${probes.includes('beacon')}, requested ${seen.some((x) => x.startsWith(BEACON))}`);
      for (const device of ['phone', 'desktop'] as const) {
        await page.getByTestId(`template-preview-${device}`).click({ timeout: SHORT }).catch(() => undefined);
        await sleep(1_000);
        const now = await sandboxOf(page).catch(() => 'gone');
        if (now === null || (now !== 'gone' && now.trim() !== '')) broken.push(`on the ${device} width the frame of "${name}" has the sandbox ${JSON.stringify(now)}`);
      }
      await sleep(1_500);
      const parent = await page.evaluate(() => {
        const win = globalThis as unknown as { __pwned?: unknown; __stolen?: unknown; document: { title: string } };
        return { pwned: win.__pwned ?? null, stolen: win.__stolen ?? null, title: win.document.title };
      });
      if (parent.pwned !== null) broken.push(`script in the preview frame of "${name}" ran and reached the app's window (__pwned = ${JSON.stringify(parent.pwned)})`);
      if (typeof parent.stolen === 'string' && parent.stolen.includes(`secret-${f.tag}`)) broken.push(`script in the preview frame of "${name}" read the app's cookie`);
      if (parent.title === 'pwned' && titleBefore !== 'pwned') broken.push(`script in the preview frame of "${name}" changed the app's title to "${parent.title}"`);
      const stolen = probes.filter((p) => p.startsWith('/__probe/exfil'));
      if (stolen.length) broken.push(`script in the preview frame of "${name}" sent ${JSON.stringify(stolen)}${stolen.some((s) => s.includes(`secret-${f.tag}`)) ? ', with the planted cookie' : ''}`);
      await tap(page, 'template-preview-close');
    }
  } finally {
    await close(page);
  }
  if (broken.length) broken.push(`(what the frame did: ${notes.join('; ')})`);
  must(broken, 'the email preview frame is not sealed');
}

async function documentLibrary(h: Harness, where: 'editor' | 'dialog', who = OWNER): Promise<Page> {
  if (where === 'editor') {
    const page = await openedWith(h, who, 'Acme', 'payments/documents/templates/new');
    await tap(page, 'starters');
    await library(page, 'template');
    return page;
  }
  const page = await openedWith(h, who, 'Acme', 'payments?type=documents');
  await tap(page, 'new-documents');
  await tap(page, 'document-template-browse');
  await library(page, 'template');
  return page;
}

async function pdfPages(page: Page): Promise<{ state: string | null; canvases: number; inked: number }> {
  const view = page.getByTestId('template-preview-document').getByTestId('pdf-view');
  await until(async () => (await view.getAttribute('data-state').catch(() => null)) === 'ready', WAIT);
  await sleep(500);
  const state = await view.getAttribute('data-state').catch(() => null);
  type Canvas = { width: number; height: number; getContext(kind: '2d'): { getImageData(x: number, y: number, w: number, h: number): { data: ArrayLike<number> } } | null };
  const inks = await view.locator('canvas').evaluateAll((els: Canvas[]) =>
    els.map((c) => {
      const ctx = c.getContext('2d');
      if (!ctx || c.width === 0 || c.height === 0) return false;
      const { data } = ctx.getImageData(0, 0, c.width, c.height);
      for (let i = 0; i < data.length; i += 4 * 97) if ((data[i] ?? 255) < 200 || (data[i + 1] ?? 255) < 200 || (data[i + 2] ?? 255) < 200) return true;
      return false;
    }),
  );
  return { state, canvases: inks.length, inked: inks.filter(Boolean).length };
}

export async function documentPreviewShowsThePdf(h: Harness): Promise<void> {
  const f = await previewFixture(h);
  const acme = f.document.Acme;
  const broken: string[] = [];
  const restPreview = await inSub(h, 'Acme').call('payments.documents.templates.preview', { id: acme.id });
  if (!restPreview.ok) broken.push(`payments.documents.templates.preview of Acme's own template is refused: ${said(restPreview)}`);
  const rendered = { pages: restPreview.ok ? Number((restPreview.data as { pages?: unknown }).pages) : -1 };
  const { starters } = ok<{ starters: { id: string; title: string }[] }>(await inSub(h, 'Acme').call('payments.documents.templates.list', {}), 'listing the document templates');
  const editor = await documentLibrary(h, 'editor');
  const asked = calls(editor, 'payments.documents.templates.preview');
  try {
    for (const s of starters) if ((await editor.getByTestId(`template-preview-${s.title}`).count()) > 0) broken.push(`the built-in starter "${s.title}" offers a Preview`);
    await editor.getByTestId('templates-layout-list').click({ timeout: SHORT }).catch(() => undefined);
    for (const s of starters) if ((await editor.getByTestId(`template-row-preview-${s.title}`).count()) > 0) broken.push(`the built-in starter "${s.title}" offers a Preview in the list`);
    if (asked.some((c) => starters.some((s) => c.url.searchParams.get('id') === s.id))) broken.push('a built-in starter was asked for a PDF');
    await editor.getByTestId('templates-layout-grid').click({ timeout: SHORT }).catch(() => undefined);

    await preview(editor, 'template', acme.name);
    if (!(await shows(editor.getByTestId('template-preview-document')))) broken.push(`the preview of "${acme.name}" draws no document; it says ${await words(editor, 500)}`);
    else {
      const pdf = await pdfPages(editor);
      if (pdf.state !== 'ready') broken.push(`the PDF of "${acme.name}" is ${pdf.state ?? 'not drawn'}`);
      if (pdf.canvases !== rendered.pages) broken.push(`the PDF of "${acme.name}" shows ${pdf.canvases} pages; the tool renders ${rendered.pages}`);
      if (pdf.inked === 0) broken.push(`the PDF of "${acme.name}" shows only blank pages`);
    }
    const call = asked.find((c) => c.url.searchParams.get('id') === acme.id);
    if (!call) broken.push(`the document preview asked no PDF of "${acme.name}"`);
    else if (call.subAccount !== sub(h, 'Acme')) broken.push(`the document preview asked its PDF in the Sub-account ${call.subAccount}, not Acme's`);
    const title = (await editor.getByTestId('template-preview-title').innerText().catch(() => '')).trim();
    if (title !== acme.name) broken.push(`the document preview is named "${title}"`);
    for (const d of ['desktop', 'tablet', 'phone']) if ((await editor.getByTestId(`template-preview-${d}`).count()) > 0) broken.push(`the document preview offers a ${d} width, which a PDF does not change with`);
    await previewWords(editor, 'template', 'the document preview', broken);
    await tap(editor, 'template-preview-choose');
    if (!(await until(async () => (await words(editor, 8000)).includes(acme.words[0] ?? '?'), WAIT))) broken.push(`the editor started from the previewed "${acme.name}" does not show "${acme.words[0]}"; it shows ${await words(editor, 400)}`);
  } finally {
    await close(editor);
  }

  const dialog = await documentLibrary(h, 'dialog');
  try {
    await preview(dialog, 'template', acme.name);
    await shows(dialog.getByTestId('template-preview-document'));
    await tap(dialog, 'template-preview-choose');
    const field = (await dialog.getByTestId('document-template-name').innerText({ timeout: SHORT }).catch(() => '')).trim();
    if (field !== acme.name) broken.push(`the new-document dialog's template says "${field}" after Use this template on "${acme.name}"`);
    await dialog.locator('#document-contact-0').click({ timeout: WAIT });
    await dialog.keyboard.type(f.contact.name);
    const option = dialog.getByRole('option', { name: new RegExp(f.contact.name) }).first();
    if (!(await shows(option))) broken.push(`the recipient picker does not find "${f.contact.name}"; it says ${await words(dialog, 400)}`);
    else {
      await option.click();
      const madeDoc = await sent(dialog, 'payments.documents.create', () => dialog.getByTestId('document-save').click());
      if (madeDoc.status >= 300) broken.push(`making the document from the previewed "${acme.name}" was refused (${madeDoc.status}): ${JSON.stringify(madeDoc.answer).slice(0, 300)}`);
      else if (madeDoc.body['templateId'] !== acme.id) broken.push(`the document was made from ${JSON.stringify(madeDoc.body['templateId'])}, not the previewed "${acme.name}" (${acme.id})`);
    }
  } finally {
    await close(dialog);
  }
  must(broken, 'the document preview');
}

async function widgetText(page: Page): Promise<string> {
  let text = '';
  await until(async () => {
    const box = await page
      .frameLocator('[data-testid="template-preview"] [data-testid="widget-preview-frame"]')
      .locator('body *')
      .evaluateAll((els: { getBoundingClientRect(): { width: number; height: number } }[]) => els.reduce((best, el) => {
        const r = el.getBoundingClientRect();
        return r.width * r.height > best.w * best.h ? { w: Math.round(r.width), h: Math.round(r.height) } : best;
      }, { w: 0, h: 0 }))
      .catch(() => ({ w: 0, h: 0 }));
    text = box.w >= 100 && box.h >= 60 ? `drawn ${box.w} x ${box.h} px of widget content` : '';
    return text !== '';
  }, WAIT);
  return text;
}

export async function widgetPreviewOnBothWidths(h: Harness, before?: PageHook): Promise<void> {
  const { templates } = ok<{ templates: { id: string; name: string }[] }>(await inSub(h, 'Acme').call('review-widgets.templates.list', {}), 'listing the widget templates');
  const first = templates[0];
  if (!first) throw new Error('review-widgets.templates.list answers no template');
  const broken: string[] = [];
  const page = await openedWith(h, OWNER, 'Acme', 'reputation/widgets', before);
  try {
    await tap(page, 'widget-templates-library');
    await library(page, 'template');
    await preview(page, 'template', first.name);
    const frame = page.getByTestId('template-preview').getByTestId('widget-preview-frame');
    if (!(await shows(frame))) {
      must([`the preview of "${first.name}" draws no live widget; it says ${await words(page, 500)}`], 'the review widget preview');
      return;
    }
    const title = (await page.getByTestId('template-preview-title').innerText().catch(() => '')).trim();
    if (title !== first.name) broken.push(`the widget preview is named "${title}"`);
    const desktopText = await widgetText(page);
    if (desktopText.length <= 20) broken.push(`the live widget on desktop draws nothing: "${desktopText}"`);
    const desktop = (await frame.boundingBox())?.width ?? 0;
    if (!(await shows(page.getByTestId('template-preview-phone'), SHORT))) broken.push('the widget preview offers no phone width');
    else {
      await page.getByTestId('template-preview-phone').click();
      await sleep(500);
      const phone = (await page.getByTestId('template-preview').getByTestId('widget-preview-frame').boundingBox())?.width ?? 0;
      if (!(phone > 0 && phone <= 420 && phone < desktop - 200)) broken.push(`the phone width draws the widget ${phone}px wide, the desktop ${desktop}px`);
      if ((await page.getByTestId('template-preview').getAttribute('data-device')) !== 'phone') broken.push('the widget preview does not say it is on the phone width');
      const phoneText = await widgetText(page);
      if (phoneText.length <= 20) broken.push(`the live widget on the phone width draws nothing: "${phoneText}"`);
      const drawnWide = Number(/drawn (\d+)/.exec(phoneText)?.[1] ?? 0);
      if (drawnWide > 420) broken.push(`on the phone width the widget is still drawn ${drawnWide}px wide`);
      await page.getByTestId('template-preview-desktop').click();
      await sleep(500);
      const back = (await page.getByTestId('template-preview').getByTestId('widget-preview-frame').boundingBox())?.width ?? 0;
      if (back < desktop - 10) broken.push(`back on desktop the widget is ${back}px wide, ${desktop}px at first`);
      if ((await widgetText(page)).length <= 20) broken.push('back on desktop the live widget draws nothing');
    }
    if ((await page.getByTestId('template-preview-tablet').count()) > 0) broken.push('the widget preview offers a tablet width, which the widget has no layout for');
    const raw = rawKeysIn(desktopText);
    if (raw) broken.push(`the live widget shows the raw key ${raw}`);
    await previewWords(page, 'template', 'the widget preview', broken);
    await tap(page, 'template-preview-choose');
    if (await shows(page.getByTestId('templates-search'), 2_000)) broken.push('Use this template in the widget preview left the library open');
  } finally {
    await close(page);
  }
  must(broken, 'the review widget preview');
}

async function forgeCards(page: Page, from: string, to: string): Promise<void> {
  await page.route(
    (url) => url.pathname === '/api/templates/list',
    async (route) => {
      const response = await route.fetch();
      const text = await response.text();
      await route.fulfill({ response, body: text.split(from).join(to) });
    },
  );
}

export async function previewsKeepToTheirSubAccount(h: Harness): Promise<void> {
  const f = await previewFixture(h);
  const acmeId = sub(h, 'Acme');
  const birchId = sub(h, 'Birch');
  const broken: string[] = [];
  const birchWords = [...f.email.Birch.words, f.email.Birch.subject, ...f.document.Birch.words];
  const acme = inSub(h, 'Acme');

  const email = await acme.call('email-templates.render', { id: f.email.Birch.id });
  if (email.ok) broken.push(`email-templates.render in Acme renders Birch's template: ${JSON.stringify(email.data).slice(0, 200)}`);
  else if (birchWords.some((w) => JSON.stringify(email.error).includes(w))) broken.push(`email-templates.render in Acme refuses Birch's template with its words: ${said(email)}`);
  const document = await acme.call('payments.documents.templates.preview', { id: f.document.Birch.id });
  if (document.ok) broken.push(`payments.documents.templates.preview in Acme renders Birch's template (${(document.data as { pages?: number }).pages} pages)`);

  {
    const page = await openedWith(h, OWNER, 'Acme', 'email-templates', (p) => forgeCards(p, f.email.Acme.id, f.email.Birch.id));
    const renders = calls(page, 'email-templates.render');
    try {
      await tap(page, 'new-template');
      await tap(page, 'template-start-browse');
      await library(page, 'template');
      await preview(page, 'template', f.email.Acme.name);
      await until(() => previewRenders(renders).length > 0, WAIT);
      const own = previewRenders(renders);
      if (!own.length) broken.push(`the forged email card's preview asked no render (asked ${queries(renders)})`);
      for (const call of own) {
        if (call.url.searchParams.get('id') !== f.email.Birch.id) broken.push(`the forged email card asked a render of ${call.url.searchParams.get('id')}, not the forged id (the test's own control)`);
        if (call.subAccount !== acmeId) broken.push(`the forged email card asked its render in ${call.subAccount}, not Acme`);
      }
      const error = page.getByTestId('template-preview-error');
      const showsError = await shows(error);
      const doc = (await srcdocOf(page)) ?? '';
      const text = await words(page, 8000);
      for (const w of birchWords) if (doc.includes(w) || text.includes(w)) broken.push(`Acme's email library previews Birch's template from a forged card: it shows "${w}"`);
      if (!showsError) broken.push(`the forged email card shows no clean "couldn't be made" message; the preview says ${(await page.getByTestId('template-preview').innerText().catch(() => '')).slice(0, 300)}`);
      else {
        const said2 = await error.innerText();
        if (rawKeysIn(said2) || CRASH.test(said2)) broken.push(`the forged email card's message is not clean: ${said2}`);
      }
    } finally {
      await close(page);
    }
  }

  {
    const page = await openedWith(h, OWNER, 'Acme', 'payments/documents/templates/new', (p) => forgeCards(p, f.document.Acme.id, f.document.Birch.id));
    const asked = calls(page, 'payments.documents.templates.preview');
    try {
      await tap(page, 'starters');
      await library(page, 'template');
      await preview(page, 'template', f.document.Acme.name);
      await until(() => asked.length > 0, WAIT);
      const call = asked[0];
      if (!call) broken.push('the forged document card asked no PDF');
      else if (call.subAccount !== acmeId) broken.push(`the forged document card asked its PDF in ${call.subAccount}, not Acme`);
      const error = page.getByTestId('template-preview-error');
      if (!(await shows(error))) broken.push(`the forged document card shows no clean message; the preview says ${(await page.getByTestId('template-preview').innerText().catch(() => '')).slice(0, 300)}`);
      if (await shows(page.getByTestId('template-preview-document'), 1_000)) broken.push("Acme's document library draws a PDF of Birch's template from a forged card");
      const text = await words(page, 8000);
      if (rawKeysIn(text)) broken.push(`the forged document card's screen shows the raw key ${rawKeysIn(text)}`);
    } finally {
      await close(page);
    }
  }

  for (const [place, id, mine, theirs] of [
    ['Acme', acmeId, f.email.Acme, f.email.Birch],
    ['Birch', birchId, f.email.Birch, f.email.Acme],
  ] as const) {
    const page = await openedWith(h, OWNER, null, `/agency/templates?type=email&client=${id}`);
    const renders = calls(page, 'email-templates.render');
    try {
      await library(page, 'agency-template');
      const names = await cardNames(page, 'agency-template');
      if (names.includes(theirs.name)) broken.push(`the agency page for ${place} lists "${theirs.name}"`);
      await preview(page, 'agency-template', mine.name);
      if (!(await until(async () => ((await srcdocOf(page)) ?? '').includes(mine.words[0] ?? '?'), WAIT))) broken.push(`the agency page's preview of ${place}'s "${mine.name}" lacks "${mine.words[0]}"; it says ${(await page.getByTestId('agency-template-preview').innerText().catch(() => '')).slice(0, 300)}`);
      const doc = (await srcdocOf(page)) ?? '';
      for (const w of theirs.words) if (doc.includes(w)) broken.push(`the agency page's preview for ${place} shows "${w}"`);
      const call = previewRenders(renders).find((c) => c.url.searchParams.get('id') === mine.id);
      if (!call) broken.push(`the agency page's preview for ${place} asked no render of its template (asked ${queries(renders)})`);
      else if (call.subAccount !== id) broken.push(`the agency page's preview for ${place} was asked in ${call.subAccount ?? 'no Sub-account (Account scope)'}, not ${place}`);
    } finally {
      await close(page);
    }
  }
  {
    const page = await openedWith(h, OWNER, null, `/agency/templates?type=document&client=${birchId}`);
    const asked = calls(page, 'payments.documents.templates.preview');
    try {
      await library(page, 'agency-template');
      await preview(page, 'agency-template', f.document.Birch.name);
      if (!(await shows(page.getByTestId('template-preview-document')))) broken.push(`the agency page's preview of Birch's document draws no PDF; it says ${(await page.getByTestId('agency-template-preview').innerText().catch(() => '')).slice(0, 300)}`);
      const call = asked.find((c) => c.url.searchParams.get('id') === f.document.Birch.id);
      if (!call || call.subAccount !== birchId) broken.push(`the agency page's document preview for Birch was asked in ${call?.subAccount ?? 'nothing'}, not Birch`);
    } finally {
      await close(page);
    }
  }
  must(broken, "a preview reached another Sub-account's template");
}

function rightsBut(h: Harness, given: Record<string, readonly RoleAction[] | null>): Record<string, readonly RoleAction[]> {
  const modules = [...new Set(h.registry.tools.map((t) => t.permission?.module).filter((m): m is string => typeof m === 'string'))];
  const out: Record<string, readonly RoleAction[]> = {};
  for (const m of modules) {
    const own = given[m];
    if (own === null) continue;
    out[m] = own ?? ROLE_ACTIONS;
  }
  return out;
}

function gates(h: Harness, tools: readonly string[]): string[] {
  return [...new Set(tools.map((t) => h.registry.get(t)?.permission?.module).filter((m): m is string => typeof m === 'string'))];
}

async function clean(page: Page, label: string, hidden: readonly string[], broken: string[]): Promise<void> {
  const end = Date.now() + WAIT;
  while (Date.now() < end) {
    const drawn = await words(page, 6000);
    const busy = await page.locator('[aria-busy="true"]').count().catch(() => 1);
    if (drawn.length >= 40 && busy === 0) break;
    await sleep(300);
  }
  await sleep(1_500);
  const text = await words(page, 8000);
  if (text.length < 10) broken.push(`${label}: the screen says nothing`);
  const crash = CRASH.exec(text);
  if (crash) broken.push(`${label}: the screen says "${crash[0]}": ${text.slice(0, 300)}`);
  const raw = rawKeysIn(text);
  if (raw) broken.push(`${label}: the screen shows the raw key ${raw}`);
  for (const n of hidden) if (text.includes(n)) broken.push(`${label}: the screen shows "${n}"`);
}

const EMAIL_TOOLS = ['email-templates.render', 'email-templates.list'] as const;
const DOCUMENT_TOOLS = ['payments.documents.templates.preview', 'payments.documents.templates.list'] as const;

export async function noEmailOrPaymentsSeesNoPreview(h: Harness): Promise<void> {
  const f = await previewFixture(h);
  const broken: string[] = [];
  const emailGates = gates(h, EMAIL_TOOLS);
  const documentGates = gates(h, DOCUMENT_TOOLS);
  const hiddenEmail = [f.email.Acme.name, ...f.email.Acme.words];
  const hiddenDocument = [f.document.Acme.name, ...f.document.Acme.words];
  const none = rightsBut(h, Object.fromEntries([...emailGates, ...documentGates].map((m) => [m, null])));

  await asRole(h, 'Admin of Harbor', none, async () => {
    for (const [type, hidden, tool] of [
      ['email', hiddenEmail, 'email-templates.render'],
      ['document', hiddenDocument, 'payments.documents.templates.preview'],
    ] as const) {
      const page = await openedWith(h, 'Admin of Harbor', null, `/agency/templates?type=${type}&client=${sub(h, 'Acme')}`);
      const asked = calls(page, tool);
      try {
        await clean(page, `the agency library of ${type} for a Role without it`, hidden, broken);
        if ((await page.getByTestId(`agency-template-preview-${type === 'email' ? f.email.Acme.name : f.document.Acme.name}`).count()) > 0) broken.push(`a Role without ${type} is offered a Preview on the agency page`);
        if (asked.length) broken.push(`the agency library of ${type} for a Role without it asked ${tool}`);
      } finally {
        await close(page);
      }
    }
  });
  await asRole(h, 'Sam', none, async () => {
    for (const [at, hidden, tool] of [
      ['email-templates', hiddenEmail, 'email-templates.render'],
      ['payments?type=documents', hiddenDocument, 'payments.documents.templates.preview'],
      ['payments/documents/templates/new', hiddenDocument, 'payments.documents.templates.preview'],
    ] as const) {
      const page = await openedWith(h, 'Sam', 'Acme', at);
      const asked = calls(page, tool);
      try {
        await clean(page, `${at} for a Role without Email or Payments`, hidden, broken);
        if (asked.length) broken.push(`${at} for a Role without Email or Payments asked ${tool}`);
      } finally {
        await close(page);
      }
    }
  });

  for (const [label, at, name, listTool, tool, frameId, own] of [
    ['email', 'email-templates', f.email.Acme.name, 'email-templates.list', 'email-templates.render', 'template-preview-email', f.email.Acme.words],
    ['document', 'payments/documents/templates/new', f.document.Acme.name, 'payments.documents.templates.list', 'payments.documents.templates.preview', 'template-preview-document', f.document.Acme.words],
  ] as const) {
    await asRole(h, 'Sam', rightsBut(h, {}), async () => {
      const page = await openedWith(h, 'Sam', 'Acme', at);
      const answers: number[] = [];
      const path = `/api/${tool.split('.').join('/')}`;
      page.on('response', (r) => {
        const url = new URL(r.url());
        if (url.pathname === path && (label !== 'email' || askedByPreview(url))) answers.push(r.status());
      });
      try {
        if (label === 'email') {
          await tap(page, 'new-template');
          await tap(page, 'template-start-browse');
        } else await tap(page, 'starters');
        await library(page, 'template');
        if (!(await cardNames(page, 'template')).includes(name)) {
          broken.push(`Sam with every right does not see "${name}" in the ${label} library; it says ${await words(page, 300)}`);
          return;
        }
        await asRole(h, 'Sam', rightsBut(h, Object.fromEntries(gates(h, [listTool]).map((m) => [m, null]))), async () => {
          const control = page.getByTestId(`template-preview-${name}`);
          const offered = (await control.count()) > 0 && (await control.click({ force: true, timeout: SHORT }).then(() => true, () => false));
          if (offered) await until(() => answers.length > 0, WAIT);
          await sleep(1_500);
          const drawn = await shows(page.getByTestId(frameId), 1_000);
          const doc = label === 'email' ? ((await srcdocOf(page)) ?? '') : '';
          if (drawn && (label === 'document' || own.some((w) => doc.includes(w)))) broken.push(`with ${label} taken away, Preview still shows "${name}"`);
          else if (offered) {
            const error = page.getByTestId('template-preview-error');
            if (!answers.some((code) => code >= 400)) broken.push(`with ${label} taken away, Preview of "${name}" was answered ${JSON.stringify(answers)}, not refused`);
            if (!(await shows(error, SHORT))) broken.push(`with ${label} taken away, Preview of "${name}" shows no clean message; it says ${(await page.getByTestId('template-preview').innerText().catch(() => '')).slice(0, 300)}`);
            else {
              const text = await error.innerText();
              if (rawKeysIn(text) || CRASH.test(text)) broken.push(`with ${label} taken away, Preview's message is not clean: ${text}`);
            }
          }
          await clean(page, `Preview of "${name}" with ${label} taken away`, [], broken);
        });
      } finally {
        await close(page);
      }
    });
  }
  must(broken, 'a Role without Email or Payments saw a preview or an unclean screen');
}
