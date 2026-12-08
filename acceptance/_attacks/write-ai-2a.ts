// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { aiUsage, aiUsageUntil, charged, newSince, script, settleUsage } from '../_support/ai-gateway.ts';
import { E, funded } from '../_support/email.ts';
import { M, PHOTOS, SOCIAL, connectPages, postOf } from '../_support/marketing.ts';
import { ADMIN, done, poll, rest } from '../_support/steps.ts';
import * as PL from '../contracts/platform.ts';
import { adAccount, draftAd } from '../marketing/ads-support.ts';
import { audience, campaign, template } from '../marketing/email-sends.ts';

const USER = 'Sam';
const WAIT = 20_000;
type Locator = ReturnType<BrowserPage['locator']>;

const RAW = `<script>window.__xss=1</script><img src=x onerror="window.__xss=2"> 5 < 6 & "so" <iframe src="javascript:window.__xss=3"></iframe>`;
const AS_HTML = `<p>Hello <b>new patients</b> of Bayside Dental.</p><p>Book now &amp; save: 5 &lt; 6</p><script>window.__xss=4</script><img src=x onerror="window.__xss=5">`;

const visible = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const hidden = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false);

async function until(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function pageText(page: BrowserPage): Promise<string> {
  return JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700));
}

interface Asked {
  tool: string;
  input: Record<string, unknown>;
}

async function opened(h: Harness, where: string) {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 960 });
  const asks: Asked[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    const at = path.indexOf('/api/');
    if (at < 0) return;
    let input: Record<string, unknown> = {};
    try {
      input = (request.postDataJSON() ?? {}) as Record<string, unknown>;
    } catch {
    }
    asks.push({ tool: path.slice(at + '/api/'.length).split('/').join('.'), input });
  });
  await page.goto(browser.path('Acme', where));
  return { page, asks, drafts: () => asks.filter((a) => a.tool === 'ai.text.draft') };
}

const closing = async (page: BrowserPage | undefined): Promise<void> => {
  await page?.context().close().catch(() => undefined);
};

const part = (page: BrowserPage, box: string, name: string) => page.getByTestId(`${box}-${name}`);

async function openBox(expect: Expect, page: BrowserPage, box: string): Promise<void> {
  await part(page, box, 'open').click({ timeout: WAIT });
  expect.ok(await visible(part(page, box, 'panel')), `the Write with AI panel ${box} opens: ${await pageText(page)}`);
}

async function suggestion(expect: Expect, page: BrowserPage, box: string, what: string): Promise<string> {
  const shown = await visible(part(page, box, 'suggestion'));
  expect.ok(shown, `${what}: the suggestion shows (the panel says: ${JSON.stringify(await part(page, box, 'panel').innerText().catch(() => '(closed)')).slice(0, 400)})`);
  return (await part(page, box, 'suggestion').textContent()) ?? '';
}

async function write(expect: Expect, h: Harness, page: BrowserPage, box: string, brief: string, answer: string, put: 'insert' | 'replace'): Promise<void> {
  await openBox(expect, page, box);
  script(h, [{ text: answer }]);
  await part(page, box, 'box-input').fill(brief);
  await page.keyboard.press('Enter');
  await suggestion(expect, page, box, brief);
  await part(page, box, put).click({ timeout: WAIT });
  expect.ok(await hidden(part(page, box, 'panel'), 5_000), `${put} closes the panel ${box}`);
}

const xss = (page: BrowserPage): Promise<unknown> => page.evaluate('window.__xss ?? null');
const focusedId = (page: BrowserPage): Promise<unknown> => page.evaluate("document.activeElement ? document.activeElement.getAttribute('data-testid') : null");

const madeTags = (html: string): string[] => html.match(/<(?:script|img src=x|iframe)[^>]*>/gi) ?? [];

async function baysideTemplate(h: Harness, expect: Expect, n: number) {
  return done(
    expect,
    rest(h, USER),
    E.TemplateCreate,
    {
      name: `Bayside Dental welcome ${n}`,
      subject: 'Welcome to Bayside Dental',
      document: [
        { type: 'heading', props: { text: 'Welcome', level: 1 } },
        { type: 'text', props: { text: 'Dear patient,' } },
        { type: 'button', props: { text: 'Book a visit', href: 'https://baysidedental.example/book' } },
        { type: 'footer', props: { text: 'Bayside Dental, 12 Harbour Road' } },
      ],
    },
    'a Bayside Dental email template',
  );
}

interface Saved {
  subject: string;
  document: { type: string; props: Record<string, unknown> }[];
  version: number;
}

const templateOf = async (h: Harness, expect: Expect, id: string): Promise<Saved> => expect.done<Saved>(await rest(h, USER).call('email-templates.get', { id }), 'reading the template');

async function savedTemplate(h: Harness, expect: Expect, id: string, version: number): Promise<Saved> {
  return poll(async () => {
    const t = await templateOf(h, expect, id);
    return t.version > version ? t : null;
  }, 'the template saved', 30_000);
}

let made = 0;

const checks: AttackChecks = {
  'the email template editor: a text block takes a hostile answer as plain text, after its words; the email renders it escaped and no script runs; one charge each': async ({ h, expect }) => {
    await funded(h, expect);
    const tpl = await baysideTemplate(h, expect, ++made);
    const { page, drafts } = await opened(h, `email-templates/${tpl.id}`);
    try {
      expect.ok(await visible(page.getByTestId('template-editor')), `the editor shows: ${await pageText(page)}`);
      await page.getByTestId('block-1').click({ timeout: WAIT });
      const field = page.getByTestId('field-text');
      expect.ok(await visible(field), "the text block's words show");
      const before = await aiUsage(h, expect);

      await write(expect, h, page, 'field-text-write-ai', 'A short welcome for new patients', AS_HTML, 'insert');
      const inserted = await field.inputValue();
      expect.ok(inserted.startsWith('Dear patient,\n\n'), `Insert puts the answer after the block's words: ${JSON.stringify(inserted)}`);
      expect.ok(inserted.includes('Hello new patients of Bayside Dental.') && inserted.includes('Book now & save: 5 < 6'), `the answer's words are kept, its entities read: ${JSON.stringify(inserted)}`);
      expect.ok(!/<\/?(p|b|script|img)\b/i.test(inserted), `no markup of the answer is kept as markup: ${JSON.stringify(inserted)}`);

      await write(expect, h, page, 'field-text-write-ai', 'Say it again', RAW, 'replace');
      expect.equal(await field.inputValue(), RAW, "Replace puts the answer in place of the block's words, exactly");
      expect.equal(await xss(page), null, 'no script ran in the editor');

      await page.getByTestId('template-save').click({ timeout: WAIT });
      const saved = await savedTemplate(h, expect, tpl.id, tpl.version);
      expect.equal(saved.document.map((b) => b.type), ['heading', 'text', 'button', 'footer'], 'every block is kept');
      expect.equal(saved.document[1]?.props['text'], RAW, 'the block holds the answer as its words');
      const rendered = await done(expect, rest(h, USER), E.Render, { id: tpl.id }, 'rendering the template');
      expect.equal(madeTags(rendered.html), [], 'the email holds no tag of the answer as markup');
      const at = rendered.html.indexOf('xss');
      expect.ok(rendered.html.includes('&lt;script&gt;window.__xss=1&lt;/script&gt;'), `the email shows the answer's signs as words: ${rendered.html.slice(Math.max(0, at - 200), at + 200)}`);
      expect.ok(await until(async () => ((await page.getByTestId('template-preview').getAttribute('srcdoc').catch(() => null)) ?? '').includes('&lt;script&gt;window.__xss=1'), 15_000), 'the preview shows the saved words, escaped');
      expect.equal(await xss(page), null, 'no script ran on the page');

      expect.equal(drafts().length, 2, 'two asks');
      await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length >= 2, 'the AI charges settling');
      await settleUsage();
      expect.equal(new Set(charged(newSince(await aiUsage(h, expect), before)).map((u) => u.opId)).size, 2, 'each draft charged once');
    } finally {
      await closing(page);
    }
  },

  'the email template editor: a heading, a button and the subject take a many-line answer on one line; every other block is kept': async ({ h, expect }) => {
    await funded(h, expect);
    const tpl = await baysideTemplate(h, expect, ++made);
    const { page } = await opened(h, `email-templates/${tpl.id}`);
    try {
      expect.ok(await visible(page.getByTestId('template-editor')), `the editor shows: ${await pageText(page)}`);
      await page.getByTestId('block-0').click({ timeout: WAIT });
      await write(expect, h, page, 'field-text-write-ai', 'A warm heading', '"Welcome to\nBayside Dental"', 'replace');
      expect.equal(await page.getByTestId('field-text').inputValue(), 'Welcome to Bayside Dental', 'the heading is one line, without the quotation marks');
      await page.getByTestId('block-2').click({ timeout: WAIT });
      await write(expect, h, page, 'field-text-write-ai', 'A short call to book', 'Book\nyour visit', 'insert');
      expect.equal(await page.getByTestId('field-text').inputValue(), 'Book a visit Book your visit', "the button's words take the answer after them, on one line");
      await write(expect, h, page, 'editor-subject-write-ai', 'The spring whitening offer', 'Spring whitening\n\nfor the whole family', 'replace');
      expect.equal(await page.getByTestId('editor-subject').inputValue(), 'Spring whitening for the whole family', 'the subject is one line');
      await page.getByTestId('template-save').click({ timeout: WAIT });
      const saved = await savedTemplate(h, expect, tpl.id, tpl.version);
      expect.equal(saved.subject, 'Spring whitening for the whole family', 'the subject is saved');
      expect.equal(
        saved.document.map((b) => [b.type, b.props['text'], b.props['href'] ?? null]),
        [
          ['heading', 'Welcome to Bayside Dental', null],
          ['text', 'Dear patient,', null],
          ['button', 'Book a visit Book your visit', 'https://baysidedental.example/book'],
          ['footer', 'Bayside Dental, 12 Harbour Road', null],
        ],
        'each block keeps what was not written to, and the button its link',
      );
    } finally {
      await closing(page);
    }
  },

  'the email template subject reached with Tab: Insert adds the answer and keeps the subject there': async ({ h, expect }) => {
    await funded(h, expect);
    const tpl = await baysideTemplate(h, expect, ++made);
    const { page } = await opened(h, `email-templates/${tpl.id}`);
    try {
      const subject = page.getByTestId('editor-subject');
      expect.ok(await visible(subject), `the subject shows: ${await pageText(page)}`);
      await page.getByTestId('editor-name').focus();
      await page.keyboard.press('Tab');
      expect.ok(await until(async () => (await focusedId(page)) === 'editor-subject', 3_000), `Tab reaches the subject (focus on ${String(await focusedId(page))})`);
      await page.keyboard.press('Tab');
      expect.ok(await until(async () => (await focusedId(page)) === 'editor-subject-write-ai-open', 3_000), `the next Tab reaches the box's button (focus on ${String(await focusedId(page))})`);
      await page.keyboard.press('Enter');
      expect.ok(await visible(part(page, 'editor-subject-write-ai', 'panel')), 'Enter opens the panel');
      script(h, [{ text: 'Book before Friday' }]);
      await part(page, 'editor-subject-write-ai', 'box-input').fill('Ask them to book before Friday');
      await page.keyboard.press('Enter');
      await suggestion(expect, page, 'editor-subject-write-ai', 'the subject');
      await part(page, 'editor-subject-write-ai', 'insert').click({ timeout: WAIT });
      expect.equal(await subject.inputValue(), 'Welcome to Bayside Dental Book before Friday', 'Insert adds the answer to the subject the person tabbed through, and keeps the subject');
    } finally {
      await closing(page);
    }
  },

  "an email Campaign: the subject, preview text, the A/B test's second subject and the notes each take the answer, the merge-field picker still adds after it, and Save keeps them": async ({ h, expect }) => {
    await funded(h, expect);
    const tpl = await template(h, expect);
    const c = await done(
      expect,
      rest(h, USER),
      M.EmailCampaignCreate,
      { templateId: tpl.id, name: 'Bayside Dental spring news', subject: 'Spring at Bayside Dental', previewText: 'News from the clinic', notes: 'Send after the open day.' },
      'a draft email Campaign',
    );
    const { page, drafts } = await opened(h, `marketing/emails/${c.id}`);
    try {
      const subject = page.getByTestId('email-subject');
      expect.ok(await visible(subject), `the Campaign shows: ${await pageText(page)}`);
      await write(expect, h, page, 'email-subject-write-ai', 'The whitening offer', 'Whitening at half price\nthis May', 'insert');
      expect.equal(await subject.inputValue(), 'Spring at Bayside Dental Whitening at half price this May', 'the subject takes the answer after its words, on one line');
      await page.getByTestId('merge-fields-open').first().click({ timeout: WAIT });
      await page.getByTestId('merge-field-option').first().click({ timeout: WAIT });
      const withField = await subject.inputValue();
      expect.ok(/^Spring at Bayside Dental Whitening at half price this May \{\{[^}]+\}\}$/.test(withField), `a merge field goes in after the AI's words: ${JSON.stringify(withField)}`);

      await write(expect, h, page, 'email-preview-write-ai', 'What the preview adds', '“Only twenty places left”', 'replace');
      expect.equal(await page.locator('#email-preview-text').inputValue(), 'Only twenty places left', 'the preview text is the answer, without its quotation marks');

      await write(expect, h, page, 'email-notes-write-ai', 'Who signs it off', 'Maria Lopez signs it off.', 'insert');
      const values = await page.locator('textarea').evaluateAll((els) => els.map((el) => (el as unknown as { value: string }).value));
      expect.ok(values.includes('Send after the open day.\n\nMaria Lopez signs it off.'), `the notes take the answer as a new paragraph: ${JSON.stringify(values)}`);

      await page.getByTestId('email-save').click({ timeout: WAIT });
      const saved = await poll(async () => {
        const got = await done(expect, rest(h, USER), M.EmailCampaignGet, { id: c.id }, 'reading the Campaign');
        return got.subject === withField ? got : null;
      }, 'the Campaign saved', 30_000);
      expect.equal([saved.previewText, saved.notes], ['Only twenty places left', 'Send after the open day.\n\nMaria Lopez signs it off.'], 'the preview text and notes are saved as shown');

      await page.getByTestId('ab-on').click({ timeout: WAIT });
      expect.ok(await visible(page.getByTestId('ab-subject')), 'the A/B test opens');
      await write(expect, h, page, 'ab-subject-write-ai', 'Another angle on the offer', 'Your smile, half price', 'insert');
      expect.equal(await page.getByTestId('ab-subject').inputValue(), 'Your smile, half price', 'the second subject is the answer');
      expect.equal(drafts().length, 4, 'one ask for each answer');
    } finally {
      await closing(page);
    }
  },

  'a sent email Campaign and a published post show no Write with AI box': async ({ h, expect }) => {
    await funded(h, expect);
    const to = await audience(h, expect, 1);
    const c = await campaign(h, expect, to, { name: 'Bayside Dental reminder' });
    await done(expect, rest(h, USER), M.EmailCampaignSchedule, { id: c.id }, 'sending the Campaign now');
    await poll(async () => {
      const got = await done(expect, rest(h, USER), M.EmailCampaignGet, { id: c.id }, 'reading the Campaign');
      return ['draft', 'waiting-approval', 'scheduled', 'failed'].includes(got.status) ? null : got;
    }, 'the Campaign sent', 60_000);
    const sentPage = await opened(h, `marketing/emails/${c.id}`);
    try {
      expect.ok(await visible(sentPage.page.getByTestId('email-subject')), `the sent Campaign shows: ${await pageText(sentPage.page)}`);
      for (const box of ['email-subject-write-ai', 'email-preview-write-ai', 'email-notes-write-ai', 'ab-subject-write-ai']) {
        expect.equal(await part(sentPage.page, box, 'open').count(), 0, `a sent Campaign has no ${box}`);
      }
    } finally {
      await closing(sentPage.page);
    }

    const account = (await connectPages(h, expect, 1, SOCIAL)).accounts[0];
    if (!account) throw new Error('no account');
    const post = await done(expect, rest(h, USER), M.PostCreate, { accountIds: [account.id], text: 'Bayside Dental is open on Saturdays now.' }, 'a post');
    await done(expect, rest(h, USER), M.PostPublish, { id: post.id }, 'publishing the post');
    await poll(async () => ((await postOf(h, expect, post.id)).status === 'published' ? true : null), 'the post published', 60_000);
    const postPage = await opened(h, `marketing/posts/${post.id}`);
    try {
      expect.ok(await visible(postPage.page.getByTestId('post-text')), `the published post shows: ${await pageText(postPage.page)}`);
      expect.equal(await part(postPage.page, 'post-text-write-ai', 'open').count(), 0, 'a published post has no box by its words');
      expect.equal(await postPage.page.locator('[data-testid^="version-"][data-testid$="-write-ai-open"]').count(), 0, 'nor by a version');
    } finally {
      await closing(postPage.page);
    }
  },

  "a social post: an account's own version takes an answer over its network's 280 characters in full, its counter and the check say so, and only that version changes": async ({ h, expect }) => {
    await funded(h, expect);
    const social = (await connectPages(h, expect, 1, SOCIAL)).accounts[0];
    const photos = (await connectPages(h, expect, 1, PHOTOS)).accounts[0];
    if (!social || !photos) throw new Error('no accounts');
    const words = 'Bayside Dental is open on Saturdays now.';
    const post = await done(expect, rest(h, USER), M.PostCreate, { accountIds: [social.id, photos.id], text: words }, 'a post to two accounts');
    const { page } = await opened(h, `marketing/posts/${post.id}`);
    try {
      const text = page.getByTestId('post-text');
      expect.ok(await visible(text), `the post shows: ${await pageText(page)}`);
      await write(expect, h, page, 'post-text-write-ai', 'Mention the free parking', 'Free parking behind the clinic.', 'insert');
      const both = `${words}\n\nFree parking behind the clinic.`;
      expect.equal(await text.inputValue(), both, "the post's words take the answer after them");

      await page.getByTestId('post-tailor').click({ timeout: WAIT });
      const box = `version-${social.name}-write-ai`;
      expect.ok(await visible(part(page, box, 'open')), `each account's version has its own box: ${await pageText(page)}`);
      const long = `Bayside Dental now opens every Saturday from nine until one. ${'Bring the whole family for a check-up, a clean and a chat about whitening. '.repeat(5)}`.trim();
      expect.ok(long.length > 280, 'the answer is over 280 characters');
      await write(expect, h, page, box, 'A version for this network', long, 'replace');
      const versionOf = (id: string) => page.locator(`[id="version-${id}"]`).inputValue();
      expect.equal(await versionOf(social.id), long, 'the version takes the whole answer, never cut');
      expect.equal(await versionOf(photos.id), both, "the other account's version stays the post's words");
      expect.equal(await text.inputValue(), both, "and the post's words stay");
      const counter = page.locator(`label[for="version-${social.id}"]`).locator('xpath=..').locator('span.font-mono').first();
      expect.equal(await counter.textContent(), `${long.length}/280`, "the version's counter says its length against the network's");
      expect.ok(((await counter.getAttribute('class')) ?? '').includes('text-danger'), 'and shows it over');

      await page.getByTestId('post-save').click({ timeout: WAIT });
      expect.ok(await visible(page.getByTestId('post-problems')), "saving shows the network rules' problems");
      const problems = (await page.getByTestId('post-problems').textContent()) ?? '';
      expect.ok(problems.includes('280') && problems.includes(social.name), `the problem names the account and its length: ${problems}`);
      const saved = await poll(async () => {
        const p = await postOf(h, expect, post.id);
        return p.versions[social.id]?.text === long ? p : null;
      }, 'the post saved with its versions', 30_000);
      expect.equal(saved.versions[photos.id]?.text ?? saved.text, both, "the other account's version is saved as the post's words");
    } finally {
      await closing(page);
    }
  },

  "an ad: a headline takes an over-long answer on one line in full and is marked over the network's length; custom values, Add and Remove, and the Write it with AI dialog still work": async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const ad = await draftAd(h, expect, account.id, { name: `Bayside Dental whitening ${++made}` });
    if (!ad.adCampaignId) throw new Error('the ad sits in no Ad campaign');
    const value = await done(expect, rest(h, ADMIN), PL.CustomValueCreate, { name: `Clinic phone ${made}`, value: '(415) 555-0134' }, 'a custom value');
    const { page } = await opened(h, `marketing/ad-campaigns/${ad.adCampaignId}`);
    try {
      expect.ok(await visible(page.getByTestId('ads-editor')), `the editor shows: ${await pageText(page)}`);
      await page.getByTestId(`ads-editor-tree-ad-${ad.id}-open`).click({ timeout: WAIT });
      expect.ok(await visible(page.getByTestId('ads-editor-ad')), 'the ad opens');

      const headline = page.getByTestId('ads-editor-headlines-0-input');
      const long = 'Book your free whitening consult at Bayside Dental\ntoday, only a few places left';
      await write(expect, h, page, 'ads-editor-headlines-0-write-ai', 'The whitening consult', long, 'replace');
      const one = long.replace('\n', ' ');
      expect.equal(await headline.inputValue(), one, 'the headline takes the whole answer on one line, never cut');
      expect.equal(await headline.getAttribute('aria-invalid'), 'true', "the headline is marked over the network's 40 characters");
      expect.ok(((await page.getByTestId('ads-editor-headlines-0').textContent()) ?? '').includes(`${one.length}`), 'its counter says the length');

      await page.getByTestId('ads-editor-headlines-0-tag').click({ timeout: WAIT });
      await page.getByTestId(`ads-editor-headlines-0-value-${value.id}`).click({ timeout: WAIT });
      const tagged = await headline.inputValue();
      expect.ok(tagged.startsWith(one) && tagged.length > one.length, `a custom value goes in after the answer: ${tagged}`);

      const textField = page.getByTestId('ads-editor-texts-0-input');
      const texts = await textField.inputValue();
      await write(expect, h, page, 'ads-editor-texts-0-write-ai', 'Mention Saturday opening', 'Open Saturdays too.', 'insert');
      expect.equal(await textField.inputValue(), `${texts}\n\nOpen Saturdays too.`, 'the primary text takes the answer after its words');

      const rows = () => page.locator('[data-testid^="ads-editor-descriptions-"][data-testid$="-input"]').count();
      const n = await rows();
      await page.getByTestId('ads-editor-descriptions-add').click({ timeout: WAIT });
      expect.ok(await until(async () => (await rows()) === n + 1, 5_000), 'Add adds a description');
      await write(expect, h, page, `ads-editor-descriptions-${n}-write-ai`, 'The guarantee', 'Free check-up for new patients this spring at the Harbour Road clinic', 'insert');
      const added = page.getByTestId(`ads-editor-descriptions-${n}-input`);
      expect.equal(await added.inputValue(), 'Free check-up for new patients this spring at the Harbour Road clinic', 'the new description takes the answer');
      expect.equal(await added.getAttribute('aria-invalid'), 'true', "and is marked over the network's 60 characters");
      await page.getByTestId(`ads-editor-descriptions-${n}-remove`).click({ timeout: WAIT });
      expect.ok(await until(async () => (await rows()) === n, 5_000), 'Remove takes it away');
      expect.ok((await headline.inputValue()).startsWith(one), 'the headline keeps its words');

      await page.goto((await h.browser()).path('Acme', 'marketing/ads'));
      await page.getByTestId('ads-create').click({ timeout: WAIT });
      await page.getByTestId(`ads-create-network-${account.network}`).getByTestId(`ads-create-account-${account.name}`).click({ timeout: WAIT });
      await page.getByTestId('ads-create-next').click({ timeout: WAIT });
      await page.getByTestId('ads-create-start-ai').click({ timeout: WAIT });
      await page.getByTestId('ads-create-go').click({ timeout: WAIT });
      expect.ok(await visible(page.getByTestId('ads-draft-dialog')), 'the Write it with AI draft dialog opens as before');
    } finally {
      await closing(page);
    }
  },

  "an ad's primary text reached with Tab: Insert adds the answer after its words, apart from them": async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const ad = await draftAd(h, expect, account.id, { name: `Bayside Dental cleaning ${++made}` });
    if (!ad.adCampaignId) throw new Error('the ad sits in no Ad campaign');
    const { page } = await opened(h, `marketing/ad-campaigns/${ad.adCampaignId}`);
    try {
      expect.ok(await visible(page.getByTestId('ads-editor')), `the editor shows: ${await pageText(page)}`);
      await page.getByTestId(`ads-editor-tree-ad-${ad.id}-open`).click({ timeout: WAIT });
      const field = page.getByTestId('ads-editor-texts-0-input');
      expect.ok(await visible(field), 'the primary text shows');
      const words = await field.inputValue();
      expect.ok(words.trim() !== '', `the ad has a primary text: ${JSON.stringify(words)}`);
      await page.getByTestId('ads-editor-per-placement').focus();
      for (let i = 0; i < 4 && (await focusedId(page)) !== 'ads-editor-texts-0-input'; i++) await page.keyboard.press('Tab');
      expect.ok(await until(async () => (await focusedId(page)) === 'ads-editor-texts-0-input', 3_000), `Tab reaches the primary text (focus on ${String(await focusedId(page))})`);
      await page.keyboard.press('Tab');
      expect.ok(await until(async () => (await focusedId(page)) === 'ads-editor-texts-0-write-ai-open', 3_000), `the next Tab reaches the box's button (focus on ${String(await focusedId(page))})`);
      await page.keyboard.press('Enter');
      expect.ok(await visible(part(page, 'ads-editor-texts-0-write-ai', 'panel')), 'Enter opens the panel');
      script(h, [{ text: 'Open Saturdays too.' }]);
      await part(page, 'ads-editor-texts-0-write-ai', 'box-input').fill('Mention Saturday opening');
      await page.keyboard.press('Enter');
      await suggestion(expect, page, 'ads-editor-texts-0-write-ai', 'the primary text');
      await part(page, 'ads-editor-texts-0-write-ai', 'insert').click({ timeout: WAIT });
      expect.equal(await field.inputValue(), `${words}\n\nOpen Saturdays too.`, 'Insert adds the answer after the words the person tabbed through, as a paragraph of its own');
    } finally {
      await closing(page);
    }
  },
};

export default checks;
