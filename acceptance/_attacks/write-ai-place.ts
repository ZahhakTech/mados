// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { AI, answered, mark, placeSaid, script } from '../_support/ai-gateway.ts';
import { fresh } from '../_support/crm.ts';
import { CAST_SENDER, funded, sender } from '../_support/email.ts';
import { M, SOCIAL, connectPages, handReview } from '../_support/marketing.ts';
import { V } from '../_support/messaging.ts';
import { done, poll, rest, userId } from '../_support/steps.ts';
import { W, draft, email as emailStep, manual, sms as smsStep } from '../_support/workflows.ts';
import { person } from '../conversations/people.ts';
import { adAccount, draftAd } from '../marketing/ads-support.ts';

const USER = 'Sam';
const WAIT = 20_000;
const WITH_MERGE = 'See you on Thursday at ten, {{contact.first_name}}. Reply YES to confirm.';

type Locator = ReturnType<BrowserPage['locator']>;
const visible = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
const hidden = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'hidden', timeout: ms }).then(() => true, () => false);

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
  return { page, asks, drafts: () => asks.filter((a) => a.tool === 'ai.text.draft').map((a) => a.input) };
}

const closing = async (page: BrowserPage | undefined): Promise<void> => {
  await page?.context().close().catch(() => undefined);
};

const part = (page: BrowserPage, box: string, name: string) => page.getByTestId(`${box}-${name}`);

function userMessage(h: Harness, m: number): string {
  const call = answered(h, m).at(-1);
  return (call?.messages ?? []).filter((x) => x.role !== 'system').map((x) => x.content).join('\n');
}

async function write(expect: Expect, h: Harness, page: BrowserPage, box: string, brief: string, answer: string, put: 'insert' | 'replace', opener: Locator = part(page, box, 'open')): Promise<void> {
  await opener.click({ timeout: WAIT });
  expect.ok(await visible(part(page, box, 'panel')), `the Write with AI panel ${box} opens: ${await pageText(page)}`);
  script(h, [{ text: answer }]);
  await part(page, box, 'box-input').fill(brief);
  await page.keyboard.press('Enter');
  expect.ok(await visible(part(page, box, 'suggestion')), `${brief}: the suggestion shows (the panel says: ${JSON.stringify(await part(page, box, 'panel').innerText().catch(() => '(closed)')).slice(0, 400)})`);
  await part(page, box, put).click({ timeout: WAIT });
  expect.ok(await hidden(part(page, box, 'panel'), 5_000), `${put} closes the panel ${box}`);
}

async function rewrite(expect: Expect, h: Harness, page: BrowserPage, box: string, opener: Locator, action: 'shorter' | 'longer', answer: string): Promise<void> {
  await opener.click({ timeout: WAIT });
  expect.ok(await visible(part(page, box, 'panel')), `the Write with AI panel ${box} opens: ${await pageText(page)}`);
  expect.ok(await visible(part(page, box, 'rewrites'), 5_000), 'with words in the box, the rewrites are offered');
  script(h, [{ text: answer }]);
  await part(page, box, action).click({ timeout: WAIT });
  expect.ok(await visible(part(page, box, 'suggestion')), `${action}: the suggestion shows (the panel says: ${JSON.stringify(await part(page, box, 'panel').innerText().catch(() => '(closed)')).slice(0, 400)})`);
}

async function stepIn(h: Harness, expect: Expect, workflowId: string, stepId: string): Promise<Record<string, unknown> | undefined> {
  const got = await rest(h, USER).call('workflows.get', { id: workflowId });
  expect.ok(got.ok, `guard: the workflow reads: ${JSON.stringify(got).slice(0, 300)}`);
  const steps = got.ok ? ((got.data as { draft?: { steps?: Record<string, unknown>[] } }).draft?.steps ?? []) : [];
  return steps.find((x) => x['id'] === stepId);
}

async function stepPage(h: Harness, expect: Expect, workflowId: string, stepId: string) {
  const o = await opened(h, `automation/workflows/${workflowId}?step=${stepId}`);
  const panel = o.page.getByTestId('step-panel');
  expect.ok(await visible(panel), `the step's panel opens: ${await pageText(o.page)}`);
  return { ...o, panel };
}

async function manualTextWorkflow(h: Harness, expect: Expect, message: string) {
  const id = `manual-${Date.now().toString(36)}`;
  const steps = [{ id, kind: 'manual-action', action: 'sms', message, assignee: { userId: userId(h, USER) }, next: null }];
  const made = await rest(h, USER).call('workflows.create', { name: fresh('Crown follow-up'), type: 'marketing', from: { format: W.FORMAT, triggers: [], steps, settings: {} } });
  expect.ok(made.ok, `guard: the workflow with a manual text is made: ${JSON.stringify(made).slice(0, 400)}`);
  if (!made.ok) throw new Error('the workflow was not made');
  return { made: made.data as { id: string }, stepId: id };
}

const checks: AttackChecks = {
  "a workflow email step's body: the ask names an email's body as its place, with the brief alone; the model is told the brief, then an email's body with no subject line": async ({ h, expect }) => {
    await funded(h, expect);
    const from = await sender(h, expect, CAST_SENDER);
    const mail = emailStep('Your cleaning at Bayside Dental', 'Hi {{contact.first_name}},', from.address);
    const made = await draft(h, expect, fresh('Cleaning reminder'), manual([mail]));
    const { page, panel, drafts } = await stepPage(h, expect, made.id, mail.id);
    try {
      const m = mark(h);
      await write(expect, h, page, 'send-write-ai', 'Remind them of the cleaning', WITH_MERGE, 'insert', panel.getByTestId('send-write-ai-open'));
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['action'], ask['brief'], ask['place']], ['draft', 'Remind them of the cleaning', { kind: 'email-body' }], `the ask names an email's body as the place, and the brief is the person's words alone: ${JSON.stringify(ask)}`);
      const user = userMessage(h, m);
      expect.ok(user.includes(`Write this: Remind them of the cleaning. ${placeSaid('emailBody')}`), `the model is told the brief, then that it writes an email's body with no subject line: ${user.slice(0, 600)}`);
      const want = `Hi {{contact.first_name}},\n\n${WITH_MERGE}`;
      const saved = await poll(async () => {
        const step = await stepIn(h, expect, made.id, mail.id);
        return step?.['body'] === want ? step : null;
      }, 'the body saved with the answer after it', 20_000);
      expect.equal(saved['subject'], 'Your cleaning at Bayside Dental', "the step's subject is kept");
    } finally {
      await closing(page);
    }
  },

  "a workflow email step's Subject: its own box writes one line, keeps a merge field, says it is a subject line, and the step saves it": async ({ h, expect }) => {
    await funded(h, expect);
    const from = await sender(h, expect, CAST_SENDER);
    const mail = emailStep('Your cleaning', 'Hi {{contact.first_name}},', from.address);
    const made = await draft(h, expect, fresh('Cleaning reminder'), manual([mail]));
    const { page, panel, drafts } = await stepPage(h, expect, made.id, mail.id);
    try {
      const opener = panel.getByTestId('send-subject-write-ai-open');
      expect.ok(await visible(opener), `the Subject has a Write with AI box: ${await pageText(page)}`);
      expect.ok(await visible(panel.getByTestId('send-write-ai-open')), 'and the body keeps its own');
      const m = mark(h);
      await write(expect, h, page, 'send-subject-write-ai', 'The cleaning reminder', '"Time for your cleaning, {{contact.first_name}}\nBook this week"', 'replace', opener);
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['action'], ask['brief'], ask['place']], ['draft', 'The cleaning reminder', { kind: 'email-subject' }], `the ask names an email's subject line as the place, with the brief alone: ${JSON.stringify(ask)}`);
      expect.ok(userMessage(h, m).includes(`Write this: The cleaning reminder. ${placeSaid('emailSubject')}`), `the model is told it writes a subject line: ${userMessage(h, m).slice(0, 400)}`);
      const one = 'Time for your cleaning, {{contact.first_name}} Book this week';
      expect.equal(await panel.getByLabel('Subject', { exact: true }).inputValue(), one, 'the subject takes the answer on one line, merge field kept, no quotation marks');
      const saved = await poll(async () => {
        const step = await stepIn(h, expect, made.id, mail.id);
        return step?.['subject'] === one ? step : null;
      }, 'the subject saved', 20_000);
      expect.equal(saved['body'], 'Hi {{contact.first_name}},', "the step's body is kept");
    } finally {
      await closing(page);
    }
  },

  "a workflow manual text step: its message has a box that says a text of at most 160 characters, keeps a merge field, and the step saves it": async ({ h, expect }) => {
    await funded(h, expect);
    const { made, stepId } = await manualTextWorkflow(h, expect, 'Hi {{contact.first_name}},');
    const { page, panel, drafts } = await stepPage(h, expect, made.id, stepId);
    try {
      const opener = panel.getByTestId('manual-write-ai-open');
      expect.ok(await visible(opener), `the manual text's message has a Write with AI box: ${await pageText(page)}`);
      expect.ok(await visible(opener.locator('xpath=..').getByTestId('merge-fields-open')), 'beside its merge-field picker');
      const m = mark(h);
      await write(expect, h, page, 'manual-write-ai', 'Ask them to confirm Thursday', WITH_MERGE, 'insert', opener);
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['action'], ask['brief'], ask['place']], ['draft', 'Ask them to confirm Thursday', { kind: 'sms' }], `the ask names a text as the place (its 160 characters the tool's to keep), with the brief alone: ${JSON.stringify(ask)}`);
      expect.ok(userMessage(h, m).includes(`Write this: Ask them to confirm Thursday. ${placeSaid('text')}`), `the model is told it writes a text of at most 160 characters: ${userMessage(h, m).slice(0, 400)}`);
      const want = `Hi {{contact.first_name}},\n\n${WITH_MERGE}`;
      expect.equal(await panel.locator('textarea').first().inputValue(), want, 'Insert puts the answer after the message, merge field as written');
      await poll(async () => ((await stepIn(h, expect, made.id, stepId))?.['message'] === want ? true : null), 'the message saved', 20_000);
    } finally {
      await closing(page);
    }
  },

  "a workflow text step: Shorter still rewrites the body's words, and Replace saves them": async ({ h, expect }) => {
    await funded(h, expect);
    const body = 'Hi {{contact.first_name}}, this is a friendly reminder that your appointment at Bayside Dental is tomorrow morning at ten.';
    const text = smsStep(body);
    const made = await draft(h, expect, fresh('Appointment reminder'), manual([text]));
    const { page, panel, drafts } = await stepPage(h, expect, made.id, text.id);
    try {
      const shorter = 'Hi {{contact.first_name}}, see you tomorrow at ten.';
      await rewrite(expect, h, page, 'send-write-ai', panel.getByTestId('send-write-ai-open'), 'shorter', shorter);
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['action'], ask['text']], ['shorter', body], `the rewrite is asked of the body's words: ${JSON.stringify(ask)}`);
      expect.equal(await part(page, 'send-write-ai', 'suggestion').textContent(), shorter, 'the shorter text shows');
      await part(page, 'send-write-ai', 'replace').click({ timeout: WAIT });
      await poll(async () => ((await stepIn(h, expect, made.id, text.id))?.['body'] === shorter ? true : null), 'the shorter body saved', 20_000);
    } finally {
      await closing(page);
    }
  },

  "a rewrite tells the model the place: Longer on a workflow text step's body says its 160 characters": async ({ h, expect }) => {
    await funded(h, expect);
    const body = 'Hi {{contact.first_name}}, see you tomorrow at ten.';
    const text = smsStep(body);
    const made = await draft(h, expect, fresh('Appointment reminder'), manual([text]));
    const { page, panel, drafts } = await stepPage(h, expect, made.id, text.id);
    try {
      const m = mark(h);
      await rewrite(expect, h, page, 'send-write-ai', panel.getByTestId('send-write-ai-open'), 'longer', 'Hi {{contact.first_name}}, we look forward to seeing you tomorrow at ten at Bayside Dental.');
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['action'], 'brief' in ask, ask['place']], ['longer', false, { kind: 'sms' }], `guard: the page sends the place with the rewrite, and no brief: ${JSON.stringify(ask)}`);
      const user = userMessage(h, m);
      expect.ok(user.includes(body), `guard: the model was given the words to rewrite: ${user.slice(0, 400)}`);
      expect.ok(user.includes(placeSaid('text')), `the model is told the text is at most 160 characters when it makes it longer: ${user.slice(0, 600)}`);
    } finally {
      await closing(page);
    }
  },

  "an email conversation's described reply: the ask and the model say it is an email's body, with no subject line": async ({ h, expect }) => {
    await funded(h, expect);
    await sender(h, expect);
    const contact = await person(h, expect, 'Ada Lovelace', true);
    const sentMail = await done(expect, rest(h, USER), V.Send, { contactId: contact.id, channel: 'email', from: CAST_SENDER, subject: 'Your sofa delivery', body: 'Your sofa leaves our warehouse on Monday.' }, 'Sam emails Ada');
    const { page, drafts } = await opened(h, `conversations/${sentMail.conversationId}`);
    try {
      expect.ok(await visible(page.locator('[data-testid="composer-body"][data-editor="email"]')), `an email reply is written in the formatting editor: ${await pageText(page)}`);
      const m = mark(h);
      await write(expect, h, page, 'composer-write-ai', 'Offer a delivery window on Tuesday', 'We can deliver on Tuesday between nine and noon.', 'insert');
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['action'], ask['brief'], ask['place'], ask['conversationId']], ['draft', 'Offer a delivery window on Tuesday', { kind: 'email-body' }, sentMail.conversationId], `the ask names an email's body as the place, with the brief alone and the conversation by reference: ${JSON.stringify(ask)}`);
      expect.ok(!JSON.stringify(ask).includes('sofa'), `the ask holds none of the conversation's words: ${JSON.stringify(ask)}`);
      expect.ok(userMessage(h, m).includes(`Write this: Offer a delivery window on Tuesday. ${placeSaid('emailBody')}`), `the model is told it writes the body alone, with no subject line: ${userMessage(h, m).slice(0, 500)}`);
    } finally {
      await closing(page);
    }
  },

  "a social post on a 280-character network: the post's box and its version's box each say the limit, the version its network": async ({ h, expect }) => {
    await funded(h, expect);
    const social = (await connectPages(h, expect, 1, SOCIAL)).accounts[0];
    if (!social) throw new Error('no account');
    const networks = await rest(h, USER).call('social-accounts.networks', {});
    const label = networks.ok ? ((networks.data as { networks: { name: string; label: string }[] }).networks.find((n) => n.name === SOCIAL)?.label ?? '') : '';
    expect.ok(label !== '', `guard: the network has a label: ${JSON.stringify(networks).slice(0, 300)}`);
    const post = await done(expect, rest(h, USER), M.PostCreate, { accountIds: [social.id], text: 'Bayside Dental is open on Saturdays now.' }, 'a post to one account');
    const { page, drafts } = await opened(h, `marketing/posts/${post.id}`);
    try {
      expect.ok(await visible(page.getByTestId('post-text')), `the post shows: ${await pageText(page)}`);
      let m = mark(h);
      await write(expect, h, page, 'post-text-write-ai', 'Mention the free parking', 'Free parking behind the clinic.', 'insert');
      let ask = drafts().at(-1) ?? {};
      expect.equal([ask['brief'], ask['place']], ['Mention the free parking', { kind: 'social-post', maxCharacters: 280 }], `the post's ask names a social post of 280 characters, with the brief alone: ${JSON.stringify(ask)}`);
      expect.ok(userMessage(h, m).includes(`Write this: Mention the free parking. ${placeSaid('socialPostMax', { max: 280 })}`), `the model is told the post's limit: ${userMessage(h, m).slice(0, 400)}`);

      await page.getByTestId('post-tailor').click({ timeout: WAIT });
      const box = `version-${social.name}-write-ai`;
      expect.ok(await visible(part(page, box, 'open')), `the account's version has its own box: ${await pageText(page)}`);
      m = mark(h);
      await write(expect, h, page, box, 'A version for this network', 'Saturdays nine to one. Free parking.', 'replace');
      ask = drafts().at(-1) ?? {};
      expect.equal([ask['brief'], ask['place']], ['A version for this network', { kind: 'social-post', maxCharacters: 280, network: label }], `the version's ask names its network and 280 characters, with the brief alone: ${JSON.stringify(ask)}`);
      const user = userMessage(h, m);
      expect.ok(!/\{(network|max)\}/.test(user), `no placeholder is left unfilled in what the model is told: ${user.slice(0, 400)}`);
      expect.ok(user.includes(`Write this: A version for this network. ${placeSaid('socialVersion', { network: label, max: 280 })}`), `the model is told the network and its limit: ${user.slice(0, 400)}`);
    } finally {
      await closing(page);
    }
  },

  "an ad's headline: its box says an ad headline of at most the network's 40 characters": async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const ad = await draftAd(h, expect, account.id, { name: `Bayside Dental implants ${Date.now().toString(36)}` });
    if (!ad.adCampaignId) throw new Error('the ad sits in no Ad campaign');
    const { page, drafts } = await opened(h, `marketing/ad-campaigns/${ad.adCampaignId}`);
    try {
      expect.ok(await visible(page.getByTestId('ads-editor')), `the editor shows: ${await pageText(page)}`);
      await page.getByTestId(`ads-editor-tree-ad-${ad.id}-open`).click({ timeout: WAIT });
      expect.ok(await visible(page.getByTestId('ads-editor-ad')), 'the ad opens');
      const m = mark(h);
      await write(expect, h, page, 'ads-editor-headlines-0-write-ai', 'Dental implants in a day', 'Implants fitted in one day', 'replace');
      const ask = drafts().at(-1) ?? {};
      expect.equal([ask['brief'], ask['place']], ['Dental implants in a day', { kind: 'ad-headline', maxCharacters: 40 }], `the headline's ask names an ad headline of 40 characters, with the brief alone: ${JSON.stringify(ask)}`);
      expect.ok(userMessage(h, m).includes(`Write this: Dental implants in a day. ${placeSaid('adHeadline', { max: 40 })}`), `the model is told the headline's limit: ${userMessage(h, m).slice(0, 400)}`);
      expect.equal(await page.getByTestId('ads-editor-headlines-0-input').inputValue(), 'Implants fitted in one day', 'the headline takes the answer');
    } finally {
      await closing(page);
    }
  },

  'a review: Suggest with AI still writes the reply in one click, and a reply by the review with an empty brief still asks for the public reply': async ({ h, expect }) => {
    await funded(h, expect);
    const author = `Daniel Brooks ${Date.now().toString(36).slice(-4)}`;
    const r = await handReview(h, expect, { rating: 3, body: 'Friendly staff but the wait was long.', author });
    const m = mark(h);
    script(h, [{ text: 'Thank you, Daniel. We are working on our waiting times.' }]);
    const out = await done(expect, rest(h, USER), AI.TextDraft, { action: 'draft', brief: '', reviewId: r.id }, 'a reply to the review with an empty brief');
    expect.equal(out.suggestion, 'Thank you, Daniel. We are working on our waiting times.', 'the draft answers');
    expect.ok(userMessage(h, m).includes("Write the business's short public reply to the review below."), `an empty brief asks for the public reply: ${userMessage(h, m).slice(0, 400)}`);
    const { page, asks } = await opened(h, 'reputation/reviews');
    try {
      const card = page.getByTestId(`review-${author}`);
      expect.ok(await visible(card), `the review shows: ${await pageText(page)}`);
      await card.getByTestId('review-reply-open').click({ timeout: WAIT });
      const reply = card.getByTestId('review-reply-text');
      expect.ok(await visible(reply), 'the reply box opens');
      script(h, [{ text: 'Thank you for the kind words about our staff, Daniel.' }]);
      await card.getByTestId('review-suggest').click({ timeout: WAIT });
      const filled = await poll(async () => ((await reply.inputValue()) === 'Thank you for the kind words about our staff, Daniel.' ? true : null), 'the suggested reply', 15_000).catch(() => false);
      expect.ok(filled, `Suggest with AI writes the reply in one click: ${JSON.stringify(await reply.inputValue())}`);
      expect.ok(asks.some((a) => a.tool === 'reviews.reply.suggest'), 'through its own tool');
      expect.equal(asks.filter((a) => a.tool === 'ai.text.draft').length, 0, "the box's tool is not asked");
    } finally {
      await closing(page);
    }
  },
};

export default checks;
