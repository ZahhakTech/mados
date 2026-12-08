// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { opportunity, pipeline } from '../_support/crm.ts';
import { fake } from '../_support/fakes.ts';
import { channelAccount, freshPhone, texted } from '../_support/messaging.ts';
import { draft } from '../_support/payments.ts';
import { ringIn, withNumber } from '../_support/phone.ts';
import { cast, rest, userId } from '../_support/steps.ts';
import { person } from '../conversations/people.ts';

const USER = 'Sam';
const WAIT = 30_000;

const PARTS = {
  softphone: (m: string) => m.endsWith('src/messaging/phone/softphone.tsx'),
  'PDF.js': (m: string) => /pdfjs-dist\/build\/pdf\.m?js$/.test(m),
  'the PDF view': (m: string) => m.endsWith('src/money/pdf-view.tsx'),
  Tiptap: (m: string) => /node_modules\/@tiptap\/core\//.test(m),
  'Write with AI': (m: string) => m.endsWith('src/shared/write-with-ai.tsx'),
  "a conversation's thread": (m: string) => m.endsWith('src/conversations/thread.tsx'),
  'the inbox list': (m: string) => m.endsWith('src/conversations/inbox-list.tsx'),
  'the reply box': (m: string) => m.endsWith('src/conversations/composer.tsx'),
  'New message': (m: string) => m.endsWith('src/conversations/new-message.tsx'),
  "a document's panel": (m: string) => m.endsWith('src/money/payments/document-detail.tsx'),
  'Send document': (m: string) => m.endsWith('src/money/payments/documents.tsx'),
} as const;
type Part = keyof typeof PARTS;

function loaded(page: BrowserPage) {
  const modules = new Set<string>();
  const reading: Promise<void>[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (!/\.m?[jt]sx?$/.test(url.pathname) || response.status() !== 200) return;
    if (url.pathname.startsWith('/src/') || url.pathname.includes('/node_modules/')) modules.add(url.pathname.replace(/^\//, ''));
    reading.push(
      response.text().then(
        (body) => {
          for (const line of body.matchAll(/^\/\/ (\S+\.(?:[cm]?[jt]sx?))$/gm)) if (line[1]) modules.add(line[1]);
        },
        () => undefined,
      ),
    );
  });
  const now = async (): Promise<Set<string>> => {
    await Promise.all(reading);
    return modules;
  };
  return {
    now,
    async has(parts: readonly Part[]): Promise<Part[]> {
      const all = [...(await now())];
      return parts.filter((part) => all.some(PARTS[part]));
    },
  };
}

const visible = (locator: ReturnType<BrowserPage['locator']>, ms = WAIT): Promise<boolean> => locator.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const hiddenIn = (locator: ReturnType<BrowserPage['locator']>, ms = WAIT): Promise<boolean> => locator.waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false);
const words = async (page: BrowserPage): Promise<string> => JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600));

function failures(page: BrowserPage): string[] {
  const said: string[] = [];
  page.on('pageerror', (error) => said.push(`page error: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && /dynamically imported module|module script failed|before initialization|ChunkLoadError/i.test(message.text())) said.push(`console: ${message.text()}`);
  });
  return said;
}

async function opened(h: Harness, where: string) {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 960 });
  const seen = loaded(page);
  const errors = failures(page);
  await page.goto(browser.path('Acme', where));
  return { page, seen, errors };
}

const closing = async (page: BrowserPage | undefined): Promise<void> => {
  await page?.context().close().catch(() => undefined);
};

async function settled(page: BrowserPage, ms = 2_000): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: WAIT }).catch(() => undefined);
  await page.waitForTimeout(ms);
}

const HEAVY_OFF_CONTACTS: Part[] = ['PDF.js', 'the PDF view', 'Tiptap', 'the reply box', 'New message', "a document's panel", 'Send document'];
const CLAIMED_OFF_CONTACTS: Part[] = ['Write with AI', "a conversation's thread", 'the inbox list'];

async function contactsList(h: Harness, expect: Expect, parts: readonly Part[]): Promise<Part[]> {
  await person(h, expect, 'Zygmunt');
  const browser = await h.browser();
  const out = await browser.page();
  let page: BrowserPage | undefined;
  try {
    const signedOut = loaded(out);
    await out.goto(`${browser.origin}/sign-in`);
    await settled(out);
    const signedOutModules = [...(await signedOut.now())];
    expect.ok(signedOutModules.some((m) => m.startsWith('src/')), `the signed-out sign-in page's files name their modules (${signedOutModules.length} read): ${await words(out)}`);
    expect.equal(await signedOut.has(['softphone']), [], 'the signed-out sign-in page loads no softphone');

    const contacts = await opened(h, 'contacts');
    page = contacts.page;
    expect.ok(await visible(page.getByTestId('softphone-toggle')), `the softphone's button shows in the top bar of the signed-in Contacts list: ${await words(page)}`);
    await settled(page);
    const all = [...(await contacts.seen.now())];
    expect.ok(all.some((m) => m.endsWith('src/crm/contacts-pages.tsx')), `the Contacts list's own module was read among ${all.length}`);
    expect.equal(await contacts.seen.has(['softphone']), ['softphone'], 'the softphone loads on a signed-in screen, after the shell');
    const heavy = await contacts.seen.has(parts);
    await page.getByTestId('softphone-toggle').click();
    expect.ok(await visible(page.getByTestId('softphone-panel')), `the softphone opens from its button: ${await words(page)}`);
    await settled(page, 1_000);
    const opening = await contacts.seen.has(parts);
    return [...new Set([...heavy, ...opening])];
  } finally {
    await closing(out);
    await closing(page);
  }
}

async function documentsCard(h: Harness, expect: Expect): Promise<void> {
  const who = await person(h, expect, 'Ada Lovelace', true);
  const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: `Kitchen refit ${Date.now().toString(36)}`, contactId: who.id });
  let page: BrowserPage | undefined;
  try {
    const at = await opened(h, `opportunities/${deal.id}`);
    page = at.page;
    expect.ok(await visible(page.getByTestId('documents-card')), `the Opportunity's documents card shows: ${await words(page)}`);
    await page.getByTestId('documents-card-send').click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('document-dialog')), `Send document opens from the documents card: ${await words(page)}`);
    expect.equal(await at.seen.has(['Send document', "a document's panel"]), ['Send document', "a document's panel"], "Send document and a document's panel are loaded once the card is drawn");
  } finally {
    await closing(page);
  }
}

async function contactPage(h: Harness, expect: Expect): Promise<void> {
  await funded(h, expect);
  await channelAccount(h, expect, 'Acme main number');
  const ada = await person(h, expect, 'Ada Lovelace');
  const asked = `Can the oak table come on Friday? ${Date.now().toString(36)}`;
  await texted(h, expect, ada, asked);
  const never = await person(h, expect, 'Bob');
  let page: BrowserPage | undefined;
  let other: BrowserPage | undefined;
  try {
    const at = await opened(h, `contacts/${ada.id}`);
    page = at.page;
    const card = page.getByTestId('contact-conversation');
    expect.ok(await visible(card), `the Contact's conversation card shows: ${await words(page)}`);
    expect.ok(await visible(card.getByText(asked)), `the thread shows the Contact's text: ${await words(page)}`);
    expect.ok(await visible(card.getByTestId('composer-body')), `the reply box shows: ${await words(page)}`);
    expect.equal(await at.seen.has(["a conversation's thread", 'the reply box', 'New message']), ["a conversation's thread", 'the reply box', 'New message'], 'the thread, the reply box and New message load with the conversation they draw');

    script(h, [{ text: 'Yes, Friday works. We will bring it in the morning.' }]);
    await card.getByTestId('composer-write-ai-open').click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('composer-write-ai-panel')), `the Write with AI panel opens: ${await words(page)}`);
    expect.equal(await at.seen.has(['Write with AI']), ['Write with AI'], 'Write with AI is loaded once the reply box offering it is drawn');
    await page.getByTestId('composer-write-ai-reply').click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('composer-write-ai-suggestion')), `the model's next reply shows: ${await words(page)}`);
    expect.equal(((await page.getByTestId('composer-write-ai-suggestion').textContent()) ?? '').trim(), 'Yes, Friday works. We will bring it in the morning.', 'the suggestion is what the model wrote');
    await page.keyboard.press('Escape');

    await card.getByTestId('contact-conversation-call').click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('softphone-panel')), `the Call button opens the softphone: ${await words(page)}`);
    expect.ok(await visible(page.getByTestId('dial-contact').getByText('Ada Lovelace')), `the softphone dials the Contact: ${await words(page)}`);
    await page.getByTestId('softphone-close').click({ timeout: WAIT });

    const fresh = await opened(h, `contacts/${never.id}`);
    other = fresh.page;
    const theirs = other.getByTestId('contact-conversation');
    expect.ok(await visible(theirs.getByTestId('contact-conversation-new')), `a Contact never written to offers New message: ${await words(other)}`);
    await theirs.getByTestId('contact-conversation-new').click();
    expect.ok(await visible(other.getByTestId('new-message')), `New message opens: ${await words(other)}`);
    expect.ok(await visible(other.getByTestId('new-message-body')), `New message has its box: ${await words(other)}`);
  } finally {
    await closing(page);
    await closing(other);
  }
}

async function swapPdf(page: BrowserPage, base64: string): Promise<void> {
  await page.route('**/api/payments/invoices/pdf**', async (route) => {
    const response = await route.fetch();
    const swap = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(swap) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'pdfBase64' ? base64 : swap(v)])) : value;
    await route.fulfill({ response, json: swap(await response.json()) });
  });
}

async function invoicePdf(h: Harness, expect: Expect): Promise<void> {
  const who = await person(h, expect, 'Cy', true);
  const invoice = await draft(h, expect, who.id);
  let page: BrowserPage | undefined;
  let bad: BrowserPage | undefined;
  try {
    const at = await opened(h, `payments/invoices/${invoice.id}`);
    page = at.page;
    expect.ok(await visible(page.getByTestId('invoice-editor')), `the invoice opens: ${await words(page)}`);
    await settled(page);
    expect.equal(await at.seen.has(['PDF.js']), [], 'an invoice loads no PDF.js before its PDF is drawn');
    await page.getByTestId('invoice-more').click({ timeout: WAIT });
    await page.getByTestId('invoice-pdf').click({ timeout: WAIT });
    const view = page.getByTestId('invoice-pdf-panel').getByTestId('pdf-view');
    expect.ok(await visible(page.locator('[data-testid="invoice-pdf-panel"] [data-testid="pdf-view"][data-state="ready"]'), 60_000), `the PDF draws (state ${await view.getAttribute('data-state').catch(() => null)}): ${await words(page)}`);
    expect.ok((await view.locator('canvas').count()) > 0, 'the PDF is drawn on a canvas page by page');
    expect.equal(await at.seen.has(['PDF.js']), ['PDF.js'], 'PDF.js loads when the first PDF is drawn');

    const broken = await opened(h, `payments/invoices/${invoice.id}`);
    bad = broken.page;
    await swapPdf(bad, Buffer.from('this is not a PDF at all').toString('base64'));
    expect.ok(await visible(bad.getByTestId('invoice-editor')), `the invoice opens again: ${await words(bad)}`);
    await bad.getByTestId('invoice-more').click({ timeout: WAIT });
    await bad.getByTestId('invoice-pdf').click({ timeout: WAIT });
    expect.ok(await visible(bad.locator('[data-testid="invoice-pdf-panel"] [data-testid="pdf-view"][data-state="error"]'), 60_000), `a PDF that does not parse shows the error notice: ${await words(bad)}`);
    const notice = (await bad.locator('[data-testid="invoice-pdf-panel"] [data-testid="pdf-view"]').innerText()).trim();
    expect.ok(notice.length > 0, 'the error notice says why');
  } finally {
    await closing(page);
    await closing(bad);
  }
}

const lastName = (word: string) => `${word}${Date.now().toString(36)}`;

async function namedTalker(h: Harness, expect: Expect, last: string, body: string) {
  await channelAccount(h, expect, 'Acme main number');
  const who = await cast(h, expect, 'Ada Lovelace', { phone: freshPhone(), lastName: last });
  const { conversation } = await texted(h, expect, who, body);
  return { who, conversation, name: `Ada ${last}` };
}

async function openFromList(page: BrowserPage, expect: Expect, last: string, contactId: string): Promise<void> {
  await page.getByTestId('list-search').fill(last);
  const row = page.getByTestId('record-row').filter({ hasText: last });
  expect.ok(await visible(row.first()), `the Contacts list finds ${last}: ${await words(page)}`);
  await page.evaluate(() => {
    (globalThis as unknown as { stayedInApp?: boolean }).stayedInApp = true;
  });
  await row.first().getByRole('link').first().click({ timeout: WAIT });
  await page.waitForURL((url) => url.pathname.endsWith(`/contacts/${contactId}`), { timeout: WAIT });
  expect.equal(await page.evaluate(() => (globalThis as unknown as { stayedInApp?: boolean }).stayedInApp === true), true, "the Contact's page opened in the app, not by a new page load");
}

async function threadFromContacts(h: Harness, expect: Expect): Promise<void> {
  const asked = `Is the sofa still in stock? ${Date.now().toString(36)}`;
  const last = lastName('Brantwood');
  const { who } = await namedTalker(h, expect, last, asked);
  let page: BrowserPage | undefined;
  try {
    const at = await opened(h, 'contacts');
    page = at.page;
    expect.ok(await visible(page.getByTestId('record-row').first()), `the Contacts list shows its rows: ${await words(page)}`);
    await settled(page);
    expect.equal(await at.seen.has(["a conversation's thread", 'the inbox list', 'the reply box', 'New message', 'Write with AI']), [], 'the Contacts list loaded no part of a conversation before one is opened');
    await openFromList(page, expect, last, who.id);
    const card = page.getByTestId('contact-conversation');
    expect.ok(await visible(card), `the Contact's conversation card shows: ${await words(page)}`);
    expect.ok(await visible(card.getByText(asked)), `the thread shows the Contact's text: ${await words(page)}`);
    expect.ok(await visible(card.getByTestId('composer-body')), `the reply box shows: ${await words(page)}`);
    expect.equal(await at.seen.has(["a conversation's thread", 'the reply box', 'New message']), ["a conversation's thread", 'the reply box', 'New message'], 'the thread, the reply box and New message load once the conversation is drawn');
    await card.getByTestId('composer-body').fill('Yes, we have two left.');
    expect.equal(await card.getByTestId('composer-body').inputValue(), 'Yes, we have two left.', 'the reply box takes a reply');
    expect.equal(at.errors, [], 'no page error and no part that failed to load');
  } finally {
    await closing(page);
  }
}

async function inboxOpens(h: Harness, expect: Expect): Promise<void> {
  const asked = `Can I move my delivery to Tuesday? ${Date.now().toString(36)}`;
  const { conversation, name } = await namedTalker(h, expect, lastName('Calloway'), asked);
  let page: BrowserPage | undefined;
  try {
    const at = await opened(h, 'conversations');
    page = at.page;
    const row = page.locator(`a[data-testid="conversation-row"][href$="/conversations/${conversation.id}"]`);
    expect.ok(await visible(row), `the inbox lists the conversation: ${await words(page)}`);
    expect.ok(await visible(row.filter({ hasText: name })), `the inbox's row names the Contact ${name}: ${JSON.stringify(await row.innerText().catch(() => ''))}`);
    await row.click({ timeout: WAIT });
    const thread = page.getByTestId('thread');
    expect.ok(await visible(thread.getByText(asked)), `the thread draws the Contact's text: ${await words(page)}`);
    expect.ok(await visible(page.getByTestId('composer-body')), `the reply box shows: ${await words(page)}`);
    expect.equal(await at.seen.has(['the inbox list', "a conversation's thread", 'the reply box']), ['the inbox list', "a conversation's thread", 'the reply box'], 'the inbox loads its list, the thread and the reply box');
    expect.equal(at.errors, [], 'no page error and no part that failed to load');
  } finally {
    await closing(page);
  }
}

async function noteWriteAi(h: Harness, expect: Expect): Promise<void> {
  await funded(h, expect);
  const last = lastName('Halvorsen');
  const who = await cast(h, expect, 'Ada Lovelace', { phone: freshPhone(), lastName: last });
  const answer = `Prefers a morning delivery, side gate. ${Date.now().toString(36)}`;
  let page: BrowserPage | undefined;
  try {
    const at = await opened(h, 'contacts');
    page = at.page;
    expect.ok(await visible(page.getByTestId('record-row').first()), `the Contacts list shows its rows: ${await words(page)}`);
    await settled(page);
    expect.equal(await at.seen.has(['Write with AI']), [], 'the Contacts list loaded no Write with AI');
    await openFromList(page, expect, last, who.id);
    const timeline = page.getByTestId('timeline').first();
    expect.ok(await visible(timeline), `the Contact's timeline shows: ${await words(page)}`);
    const open = timeline.getByTestId('note-write-ai-open');
    expect.ok(await visible(open), `the note box offers Write with AI once it loads: ${await words(page)}`);
    expect.equal(await at.seen.has(['Write with AI']), ['Write with AI'], 'Write with AI loads once the note box is drawn');
    await open.click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('note-write-ai-panel')), `the note's Write with AI opens: ${await words(page)}`);
    script(h, [{ text: answer }]);
    await page.getByTestId('note-write-ai-box-input').fill('Note how she wants the delivery');
    await page.keyboard.press('Enter');
    const suggestion = page.getByTestId('note-write-ai-suggestion');
    expect.ok(await visible(suggestion), `the model's note shows: ${JSON.stringify(await page.getByTestId('note-write-ai-panel').innerText().catch(() => '(closed)')).slice(0, 400)}`);
    expect.equal(((await suggestion.textContent()) ?? '').trim(), answer, 'the suggestion is what the model wrote');
    await page.getByTestId('note-write-ai-insert').click({ timeout: WAIT });
    expect.ok(await hiddenIn(page.getByTestId('note-write-ai-panel'), 5_000), 'Insert closes the Write with AI panel');
    const input = timeline.getByTestId('note-input');
    expect.equal(await input.inputValue(), answer, 'Insert fills the empty note box');
    const sent = page.waitForResponse((r) => r.url().includes('/records/notes/create'), { timeout: WAIT }).then((r) => r.status(), () => 0);
    await timeline.getByRole('button', { name: 'Add note' }).click({ timeout: WAIT });
    expect.equal(await sent, 200, 'Add note sends the note (records.notes.create)');
    expect.ok(await visible(timeline.getByTestId('timeline-entry').filter({ hasText: answer })), `the note shows in the timeline: ${await words(page)}`);
    expect.equal(await input.inputValue(), '', 'the note box is empty again');
    const notes = await rest(h, USER).call('records.timeline.list', { recordId: who.id, types: ['note'] });
    expect.ok(notes.ok && JSON.stringify(notes.data).includes(answer), `the note is kept: ${JSON.stringify(notes).slice(0, 400)}`);
    expect.equal(at.errors, [], 'no page error and no part that failed to load');
  } finally {
    await closing(page);
  }
}

async function ringingFor(h: Harness, callId: string): Promise<void> {
  const end = Date.now() + WAIT;
  let last = '';
  for (;;) {
    const page = await rest(h, USER).call('calls.list', { ringing: true });
    last = JSON.stringify(page).slice(0, 400);
    if (page.ok && (page.data as { calls: { id: string }[] }).calls.some((c) => c.id === callId)) return;
    if (Date.now() > end) throw new Error(`the call rings for Sam (calls.list { ringing: true }), not within ${WAIT / 1000} s: ${last}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function incomingRing(h: Harness, expect: Expect): Promise<void> {
  const main = await channelAccount(h, expect, 'Acme main number');
  const last = lastName('Ostrowski');
  const caller = await cast(h, expect, 'Bob', { phone: freshPhone(), lastName: last });
  const name = `Bob ${last}`;
  const pages: BrowserPage[] = [];
  try {
    const list = await opened(h, 'contacts');
    pages.push(list.page);
    const elsewhere = await opened(h, 'opportunities');
    pages.push(elsewhere.page);
    const screens = [['the Contacts list', list.page], ['Opportunities', elsewhere.page]] as const;
    for (const [where, page] of screens) expect.ok(await visible(page.getByTestId('softphone-toggle')), `the softphone's button shows on ${where}: ${await words(page)}`);
    await settled(list.page);
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'users', userIds: [userId(h, USER)], mode: 'all-at-once' } } }, async () => {
      const rung = await ringIn(h, expect, { id: caller.id, phone: caller.phone ?? null }, 'Acme main number');
      try {
        await ringingFor(h, rung.callId);
        for (const [where, page] of screens) {
          const ringing = page.getByTestId('incoming-call');
          expect.ok(await visible(ringing), `the call rings on ${where}: ${await words(page)}`);
          expect.ok(await visible(ringing.getByText(name)), `the ring on ${where} names the caller ${name}: ${JSON.stringify(await ringing.innerText().catch(() => ''))}`);
          expect.ok(await visible(ringing.getByTestId('incoming-answer')), `the ring on ${where} offers Answer`);
        }
        expect.equal(await list.seen.has(["a conversation's thread", 'the inbox list', 'Write with AI']), [], 'ringing on the Contacts list loads no thread, inbox list or Write with AI');
        await list.page.getByTestId('incoming-decline').click({ timeout: WAIT });
        expect.ok(await hiddenIn(list.page.getByTestId('incoming-call')), `Decline stops the ring on the Contacts list: ${await words(list.page)}`);
      } finally {
        await fake(h, 'voice').hangup(rung.carrierId).catch(() => undefined);
      }
      expect.ok(await hiddenIn(elsewhere.page.getByTestId('incoming-call')), `the ring stops on Opportunities once the caller hangs up: ${await words(elsewhere.page)}`);
    });
    expect.equal([...list.errors, ...elsewhere.errors], [], 'no page error and no part that failed to load');
  } finally {
    for (const page of pages) await closing(page);
  }
}

const checks: AttackChecks = {
  'signed out, the sign-in page loads no softphone; the signed-in Contacts list loads none of PDF.js, the PDF view, Tiptap, the reply box, New message or the document parts, while the softphone loads after the shell and opens from its button': async ({ h, expect }) => {
    expect.equal(await contactsList(h, expect, HEAVY_OFF_CONTACTS), [], 'the Contacts list loads none of the parts it does not draw');
  },
  "the signed-in Contacts list loads none of Write with AI, a conversation's thread or the inbox list, its softphone opened too": async ({ h, expect }) => {
    expect.equal(await contactsList(h, expect, CLAIMED_OFF_CONTACTS), [], 'the Contacts list loads none of Write with AI, the thread or the inbox list');
  },
  "a Contact's conversation opened from the Contacts list in the app loads its thread, reply box and New message then and draws them": ({ h, expect }) => threadFromContacts(h, expect),
  "the inbox's row names the Contact and opening it draws the thread and the reply box": ({ h, expect }) => inboxOpens(h, expect),
  "a Contact's note box reached from the Contacts list loads Write with AI when drawn; it writes, Insert fills the note and Add note keeps it": ({ h, expect }) => noteWriteAi(h, expect),
  'a call ringing for Sam rings on the Contacts list and on Opportunities with the caller\'s name, loading no thread or inbox list on Contacts; Decline stops it there and the caller hanging up stops it on the other': ({ h, expect }) => incomingRing(h, expect),
  "a Contact's page loads its thread, reply box and New message with them and draws them; Write with AI in the reply box writes; the Call button opens the softphone at the Contact; New message opens for a Contact never written to": ({ h, expect }) => contactPage(h, expect),
  "an Opportunity's documents card loads Send document and a document's panel with it, and Send document opens": ({ h, expect }) => documentsCard(h, expect),
  "an invoice loads PDF.js only when its PDF is opened, and the PDF draws; one that does not parse shows the error notice": ({ h, expect }) => invoicePdf(h, expect),
};

export default checks;
