// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { castAccount, handle, unique, writeIn } from '../_support/channels.ts';
import { CAST_SENDER, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { ACME_USER } from '../_support/money.ts';
import { P as PAY, oneTime, paymentAccount, product } from '../_support/payments.ts';
import { USER, V, channelAccount, fresh, texted, without } from '../_support/messaging.ts';
import { ADMIN, done, poll, rest, userId, withRole } from '../_support/steps.ts';
import { person } from './people.ts';

const WAIT = 20_000;
const BOOKINGS = 'bookings@acme.example';
type Locator = ReturnType<BrowserPage['locator']>;

async function opened(h: Harness, who: string, where: string): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(browser.path('Acme', where));
  return page;
}

async function closing(...pages: (BrowserPage | undefined)[]): Promise<void> {
  for (const page of pages) await page?.context().close().catch(() => undefined);
}

const visible = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);

async function pageText(page: BrowserPage): Promise<string> {
  return JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900));
}

async function emailConversation(h: Harness, expect: Expect, name: string): Promise<{ contact: { id: string; email: string; firstName: string }; conversationId: string }> {
  await sender(h, expect);
  const c = await person(h, expect, name, true);
  const sent = await done(expect, rest(h, USER), V.Send, { contactId: c.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your kitchen order'), body: 'Thanks for your order.' }, `Sam emails ${name}`);
  return { contact: { id: c.id, email: c.email ?? '', firstName: name.split(' ')[0] ?? name }, conversationId: sent.conversationId };
}

const editorOf = (scope: BrowserPage | Locator, id = 'composer-body') => scope.locator(`[data-testid="${id}"][data-editor="email"]`);
const sentTo = (h: Harness, mark: number, email: string) => fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(email));

async function mailTo(h: Harness, mark: number, email: string, page: BrowserPage, what: string) {
  return poll(async () => sentTo(h, mark, email)[0] ?? null, what, 30_000).catch(async () => {
    const refusal = await page.getByTestId('send-refused').innerText({ timeout: 500 }).catch(() => '(no refusal shown)');
    throw new Error(`${what}: nothing reached the fake email provider; the page said ${JSON.stringify(refusal)}; ${await pageText(page)}`);
  });
}

async function newestOut(h: Harness, expect: Expect, conversationId: string, words: string): Promise<{ id: string; body: string; html?: string | null; subject: string | null }> {
  const entry = await poll(async () => {
    const list = await done(expect, rest(h, USER), V.MessageList, { conversationId, limit: 200 }, 'the conversation');
    return list.messages.find((m) => m.direction === 'outbound' && m.body.includes(words)) ?? null;
  }, 'the email in the conversation', 30_000);
  const raw = await rest(h, USER).call('conversations.messages.get', { id: entry.id });
  return expect.done(raw, 'reading the email as the tool answers it');
}

async function selectBack(page: BrowserPage, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await page.keyboard.press('Shift+ArrowLeft');
}

async function formattedReply(h: Harness, expect: Expect): Promise<void> {
  const t = await emailConversation(h, expect, 'Ada Lovelace');
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, `conversations/${t.conversationId}`);
    const editor = editorOf(page);
    expect.ok(await visible(editor), `an email reply is written in the formatting editor: ${await pageText(page)}`);
    expect.ok(await visible(page.getByTestId('email-toolbar'), 5_000), 'with its formatting toolbar');
    const tag = Date.now().toString(36);
    await page.getByPlaceholder('Subject').fill(`Re: delivery ${tag}`);
    await editor.click();
    await page.keyboard.type(`We deliver on `);
    await page.getByTestId('format-bold').click();
    await page.keyboard.type('Friday');
    await page.getByTestId('format-bold').click();
    await page.keyboard.type(' or ');
    await page.getByTestId('format-italic').click();
    await page.keyboard.type('Saturday');
    await page.getByTestId('format-italic').click();
    await page.keyboard.press('Enter');
    await page.getByTestId('format-bullets').click();
    await page.keyboard.type('Oak table');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Walnut chairs');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type(`Our catalogue ${tag}`);
    await selectBack(page, `Our catalogue ${tag}`.length);
    await page.getByTestId('format-link').click();
    await page.getByTestId('format-link-address').fill('example.com/catalogue');
    await page.getByTestId('format-link-apply').click();
    await page.keyboard.press('End');
    const mark = fake(h, 'email').sent.length;
    await editor.click();
    await page.keyboard.press('Control+Enter');
    const mail = await mailTo(h, mark, t.contact.email, page, 'the formatted reply');
    const html = mail.html ?? '';
    expect.ok(/<(strong|b)>Friday<\/(strong|b)>/.test(html), `Friday is bold in the email's HTML: ${html.slice(0, 600)}`);
    expect.ok(/<(em|i)>Saturday<\/(em|i)>/.test(html), `Saturday is italic: ${html.slice(0, 600)}`);
    expect.ok(/<ul>[\s\S]*Oak table[\s\S]*Walnut chairs[\s\S]*<\/ul>/.test(html) && (html.match(/<li>/g) ?? []).length >= 2, `the two items are a bulleted list: ${html.slice(0, 600)}`);
    expect.ok(new RegExp(`<a [^>]*href="https://example\\.com/catalogue"[^>]*>Our catalogue ${tag}</a>`).test(html), `the catalogue words link to https://example.com/catalogue: ${html.slice(0, 800)}`);
    const text = mail.text ?? '';
    for (const words of ['We deliver on Friday or Saturday', 'Oak table', 'Walnut chairs', `Our catalogue ${tag}`]) expect.ok(text.includes(words), `the text part has '${words}': ${JSON.stringify(text)}`);
    expect.ok(!/<[a-z]/i.test(text), `the text part holds no markup: ${JSON.stringify(text)}`);
    const read = await newestOut(h, expect, t.conversationId, 'Walnut chairs');
    expect.ok((read.html ?? '').includes('Friday') && /<(strong|b)>Friday/.test(read.html ?? ''), `conversations.messages.get answers the formatted HTML: ${String(read.html).slice(0, 300)}`);
    await page.waitForTimeout(500);
    expect.equal((await editor.innerText()).trim(), '', 'the box empties once sent');
  } finally {
    await closing(page);
  }
}

async function scriptLinkRefused(h: Harness, expect: Expect): Promise<void> {
  const t = await emailConversation(h, expect, 'Bob');
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, `conversations/${t.conversationId}`);
    const editor = editorOf(page);
    expect.ok(await visible(editor), `the formatting editor shows: ${await pageText(page)}`);
    const words = `See your invoice ${Date.now().toString(36)}`;
    await editor.click();
    await page.keyboard.type(words);
    await selectBack(page, words.length);
    await page.getByTestId('format-link').click();
    await page.getByTestId('format-link-address').fill('javascript:alert(document.cookie)');
    await page.getByTestId('format-link-apply').click();
    const inEditor = await editor.locator('a').evaluateAll((as) => as.map((a) => (a as unknown as { getAttribute(n: string): string | null }).getAttribute('href') ?? ''));
    await page.getByPlaceholder('Subject').fill('Your invoice');
    const mark = fake(h, 'email').sent.length;
    await page.getByTestId('composer-send').click({ timeout: 10_000 });
    const mail = await mailTo(h, mark, t.contact.email, page, 'the reply');
    const html = mail.html ?? '';
    expect.ok(!/javascript:/i.test(html), `the sent HTML holds no javascript: address (the editor's links: ${JSON.stringify(inEditor)}): ${html.slice(0, 500)}`);
    expect.ok((mail.text ?? '').includes(words), 'the words still go');
  } finally {
    await closing(page);
  }
}

async function fieldsEmojiSnippet(h: Harness, expect: Expect): Promise<void> {
  const t = await emailConversation(h, expect, 'Cy');
  const lines = ['Morning slots: 8am to 12pm', 'Afternoon slots: 12pm to 5pm', 'Evening slots: 5pm to 8pm'];
  const admin = rest(h, ADMIN);
  const existing = (await done(expect, admin, V.SnippetList, {}, 'listing snippets')).snippets.find((s) => s.name === 'Delivery slots');
  if (!existing) await done(expect, admin, V.SnippetCreate, { name: 'Delivery slots', body: lines.join('\n') }, "adding the snippet 'Delivery slots'");
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, `conversations/${t.conversationId}`);
    const editor = editorOf(page);
    expect.ok(await visible(editor), `the formatting editor shows: ${await pageText(page)}`);
    await page.getByPlaceholder('Subject').fill('Your delivery');
    await editor.click();
    await page.keyboard.type('Hello ');
    await page.getByTestId('merge-fields-open').click();
    await page.getByTestId('merge-field-option').filter({ hasText: '{{contact.first_name}}' }).first().click({ timeout: 10_000 });
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(', your sofa is on its way ');
    await page.getByTestId('emoji-open').click();
    await page.getByTestId('emoji-option').and(page.getByLabel('🚗', { exact: true })).click({ timeout: 10_000 });
    expect.ok((await editor.innerText()).includes('{{contact.first_name}}, your sofa is on its way 🚗'), `the field and the emoji go in where the cursor is: '${await editor.innerText()}'`);
    let mark = fake(h, 'email').sent.length;
    await page.getByTestId('composer-send').click({ timeout: 10_000 });
    let mail = await mailTo(h, mark, t.contact.email, page, 'the reply with a field and an emoji');
    expect.ok((mail.text ?? '').includes(`Hello ${t.contact.firstName}, your sofa is on its way 🚗`), `the text part has the field filled and the emoji: ${JSON.stringify(mail.text)}`);
    expect.ok((mail.html ?? '').includes(`Hello ${t.contact.firstName}, your sofa is on its way 🚗`) && !(mail.html ?? '').includes('{{'), `the HTML has them too, no field left: ${(mail.html ?? '').slice(0, 400)}`);

    await page.waitForTimeout(500);
    await page.getByPlaceholder('Subject').fill('Delivery slots');
    await page.getByTestId('snippets-open').click();
    await page.getByTestId('snippet-option').filter({ hasText: 'Delivery slots' }).click({ timeout: 10_000 });
    const paragraphs = await editor.locator('p').allInnerTexts();
    expect.equal(paragraphs.map((p) => p.trim()).filter(Boolean), lines, `the snippet's lines are the editor's lines: ${JSON.stringify(paragraphs)}`);
    mark = fake(h, 'email').sent.length;
    await page.getByTestId('composer-send').click({ timeout: 10_000 });
    mail = await mailTo(h, mark, t.contact.email, page, 'the snippet reply');
    const text = (mail.text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    expect.ok(lines.every((l) => text.includes(l)), `each of the snippet's lines is a line of the text part: ${JSON.stringify(mail.text)}`);
    const html = mail.html ?? '';
    expect.ok(lines.every((l) => new RegExp(`<p>${l}</p>`).test(html)) || /<br/.test(html), `each line is its own line in the HTML: ${html.slice(0, 500)}`);
  } finally {
    await closing(page);
  }
}

async function mergeFieldKeepsCursor(h: Harness, expect: Expect): Promise<void> {
  const t = await emailConversation(h, expect, 'Ada L.');
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, `conversations/${t.conversationId}`);
    const editor = editorOf(page);
    expect.ok(await visible(editor), `the formatting editor shows: ${await pageText(page)}`);
    await editor.click();
    await page.keyboard.type('Dear ');
    await page.getByTestId('merge-fields-open').click();
    await page.getByTestId('merge-field-option').filter({ hasText: '{{contact.first_name}}' }).first().click({ timeout: 10_000 });
    await page.waitForTimeout(800);
    const focused = await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute('data-testid') ?? null);
    await page.keyboard.type(', thank you');
    expect.equal(
      { focused, words: (await editor.innerText()).trim() },
      { focused: 'composer-body', words: 'Dear {{contact.first_name}}, thank you' },
      'after the field is picked the cursor is in the email, after it, so the words typed next follow it',
    );
  } finally {
    await closing(page);
  }
}

async function mergeFieldKeepsCursorSms(h: Harness, expect: Expect): Promise<void> {
  let page: BrowserPage | undefined;
  await channelAccount(h, expect, 'Acme main number');
  const a = await person(h, expect, 'Bob');
  const sms = (await texted(h, expect, a, fresh('Is my order ready'))).conversation;
  try {
    page = await opened(h, USER, `conversations/${sms.id}`);
    const box = page.getByTestId('composer-body');
    expect.ok(await visible(box), `the SMS reply box shows: ${await pageText(page)}`);
    await box.click();
    await page.keyboard.type('Dear ');
    await page.getByTestId('merge-fields-open').click();
    await page.getByTestId('merge-field-option').filter({ hasText: '{{contact.first_name}}' }).first().click({ timeout: 10_000 });
    await page.waitForTimeout(800);
    const focused = await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute('data-testid') ?? null);
    await page.keyboard.type(', thank you');
    expect.equal({ focused, words: await box.inputValue() }, { focused: 'composer-body', words: 'Dear {{contact.first_name}}, thank you' }, 'in the SMS box too, the words typed after the field follow it');
  } finally {
    await closing(page);
  }
}

async function plainBoxElsewhere(h: Harness, expect: Expect): Promise<void> {
  await channelAccount(h, expect, 'Acme main number');
  const a = await person(h, expect, 'Ada L.');
  const sms = (await texted(h, expect, a, fresh('Do you deliver on Sunday'))).conversation;
  const widget = await castAccount(h, expect, 'Acme chat widget');
  const chat = fake(h, 'chat');
  const visitor = await chat.open('Acme chat widget');
  const words = fresh('Is the oak table in stock');
  await chat.write(visitor, words);
  const live = await poll(async () => {
    const list = await done(expect, rest(h, USER), V.ConversationList, { filter: { channelAccountId: widget.id }, limit: 100 }, 'the inbox');
    return list.conversations.find((c) => c.lastMessage?.body === words) ?? null;
  }, 'the chat in the inbox', 30_000);
  const pages: BrowserPage[] = [];
  try {
    for (const [where, id] of [['SMS', sms.id], ['live chat', live.id]] as const) {
      const page = await opened(h, USER, `conversations/${id}`);
      pages.push(page);
      const box = page.getByTestId('composer-body');
      expect.ok(await visible(box), `${where}: the reply box shows: ${await pageText(page)}`);
      expect.equal({ tag: await box.evaluate((el) => (el as unknown as { tagName: string }).tagName), editor: await box.getAttribute('data-editor'), toolbar: await page.getByTestId('email-toolbar').count() }, { tag: 'TEXTAREA', editor: null, toolbar: 0 }, `${where}: the reply box is the plain one, with no formatting toolbar`);
    }
  } finally {
    await closing(...pages);
  }
}

async function newMessageEmail(h: Harness, expect: Expect): Promise<void> {
  await sender(h, expect);
  await sender(h, expect, BOOKINGS);
  const c = await person(h, expect, 'Bob', true);
  const email = c.email ?? '';
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, 'conversations');
    await page.getByTestId('new-message-open').click({ timeout: WAIT });
    expect.ok(await visible(page.getByTestId('new-message'), 10_000), 'New message opens its dialog');
    await page.keyboard.press('Escape');
    await page.goto((await h.browser()).path('Acme', `conversations?to=${c.id}`));
    const dialog = page.getByTestId('new-message');
    expect.ok(await visible(dialog, 15_000), `New message to Bob opens: ${await pageText(page)}`);
    const channel = dialog.getByTestId('new-message-channel');
    if (!(await channel.innerText()).includes('Email')) {
      await channel.click();
      await page.getByRole('option', { name: 'Email', exact: true }).click({ timeout: 10_000 });
    }
    const from = dialog.getByTestId('sender-select');
    expect.ok(await visible(from, 10_000), `choosing Email shows the From picker: ${JSON.stringify(await dialog.innerText())}`);
    expect.ok(await visible(dialog.getByTestId('new-message-cc'), 2_000) && await visible(dialog.getByTestId('new-message-bcc'), 2_000), 'and Cc and Bcc');
    const editor = editorOf(dialog, 'new-message-body');
    expect.ok(await visible(editor, 5_000), 'and the formatted editor');
    expect.ok(await visible(dialog.getByTestId('email-toolbar'), 2_000), 'with its toolbar');
    await from.click();
    await page.getByRole('option').filter({ hasText: BOOKINGS }).click({ timeout: 10_000 });
    await dialog.getByTestId('new-message-cc').fill('Li Wei <li.wei@example.com>');
    await dialog.getByTestId('new-message-bcc').fill('Accounts <records@acme.example>, priya.nair@example.com');
    const subject = `Your fitting ${Date.now().toString(36)}`;
    await dialog.getByLabel('Subject').fill(subject);
    await editor.click();
    await page.keyboard.type('Your fitting is on ');
    await dialog.getByTestId('format-bold').click();
    await page.keyboard.type('Tuesday at 9am');
    await dialog.getByTestId('format-bold').click();
    const mark = fake(h, 'email').sent.length;
    await dialog.getByTestId('new-message-send').click({ timeout: 10_000 });
    const mail = await poll(async () => sentTo(h, mark, email)[0] ?? null, 'the new email at the fake provider', 30_000).catch(async () => {
      const refusal = await page?.getByTestId('new-message-refused').innerText({ timeout: 500 }).catch(() => '(no refusal shown)');
      throw new Error(`the new email never reached the fake provider; the dialog said ${JSON.stringify(refusal)}`);
    });
    expect.ok(mail.from.toLowerCase().includes(BOOKINGS), `it goes from the chosen sender: ${mail.from}`);
    expect.equal(mail.subject, subject, 'with the subject typed');
    expect.equal([...(mail.cc ?? [])], ['li.wei@example.com'], 'copied to li.wei@example.com, typed with her name');
    expect.ok(/<(strong|b)>Tuesday at 9am<\/(strong|b)>/.test(mail.html ?? ''), `the bold words reach the HTML: ${(mail.html ?? '').slice(0, 300)}`);
    expect.ok((mail.text ?? '').includes('Your fitting is on Tuesday at 9am'), 'the text part has the words');
    const { rows } = await h.pools.migrator.query<{ bcc_addresses: string[] | null }>(`SELECT bcc_addresses FROM email_messages WHERE $1 = ANY (to_addresses) AND subject = $2 ORDER BY created_at DESC LIMIT 1`, [email, subject]);
    expect.equal([...(rows[0]?.bcc_addresses ?? [])].sort(), ['priya.nair@example.com', 'records@acme.example'], 'blind-copied to both, one typed with a name');
  } finally {
    await closing(page);
  }
}

interface Links {
  on: { name: string; url: string };
  off: { name: string; url: string };
}

async function links(h: Harness, expect: Expect): Promise<Links> {
  await paymentAccount(h, expect);
  const p = await product(h, expect, { name: 'Kitchen deposit', monthly: null });
  const list = async () => {
    const raw = await rest(h, USER).call('payments.links.list', { limit: 200 });
    return expect.done<{ links: { id: string; name?: string | null; url: string; active: boolean }[] }>(raw, 'listing payment links').links;
  };
  const made = await rest(h, ACME_USER).call('payments.links.create', { name: 'Spare parts', items: [{ priceId: oneTime(p).id, quantity: 1 }] });
  const spare = expect.done<{ id: string; url: string }>(made, "making the payment link 'Spare parts'");
  await done(expect, rest(h, ACME_USER), PAY.LinkUpdate, { id: spare.id, active: false }, "switching 'Spare parts' off");
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, 'payments?type=links');
    await page.getByTestId('new-links').click({ timeout: WAIT });
    const dialog = page.getByTestId('payment-link-dialog');
    expect.ok(await visible(dialog, 10_000), `the new payment link dialog opens: ${await pageText(page)}`);
    await dialog.getByTestId('payment-link-name-input').fill('Kitchen deposit');
    await dialog.getByTestId('payment-link-price-0').click();
    await page.getByRole('option').filter({ hasText: 'Kitchen deposit' }).first().click({ timeout: 10_000 });
    await dialog.getByTestId('payment-link-submit').click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
    const named = page.getByTestId('payment-link-name').filter({ hasText: 'Kitchen deposit' });
    expect.ok(await visible(named, 15_000), `the list shows the link by its name: ${await pageText(page)}`);
  } finally {
    await closing(page);
  }
  const all = await list();
  const on = all.find((l) => l.name === 'Kitchen deposit' && l.active);
  const off = all.find((l) => l.id === spare.id);
  if (!on || !off) throw new Error(`the links are not both there: ${JSON.stringify(all)}`);
  return { on: { name: 'Kitchen deposit', url: on.url }, off: { name: 'Spare parts', url: off.url } };
}

async function linkOptions(page: BrowserPage): Promise<string[]> {
  await page.getByTestId('payment-link-open').click({ timeout: 10_000 });
  await page.getByRole('menu').last().waitFor({ state: 'visible', timeout: 10_000 });
  return (await page.getByTestId('payment-link-option').allInnerTexts()).map((o) => o.replace(/\s+/g, ' ').trim());
}

async function paymentLinks(h: Harness, expect: Expect): Promise<void> {
  const l = await links(h, expect);
  const t = await emailConversation(h, expect, 'Ada Lovelace');
  await channelAccount(h, expect, 'Acme main number');
  const a = await person(h, expect, 'Cy');
  const sms = (await texted(h, expect, a, fresh('How do I pay the deposit'))).conversation;
  const pages: BrowserPage[] = [];
  try {
    const page = await opened(h, USER, `conversations/${t.conversationId}`);
    pages.push(page);
    const editor = editorOf(page);
    expect.ok(await visible(editor), `the formatting editor shows: ${await pageText(page)}`);
    await editor.click();
    await page.keyboard.type('You can pay here: ');
    const options = await linkOptions(page);
    expect.ok(options.some((o) => o.includes(l.on.name)), `the menu lists 'Kitchen deposit' by its name: ${JSON.stringify(options)}`);
    expect.ok(!options.some((o) => o.includes(l.off.name)), `and never the switched-off 'Spare parts': ${JSON.stringify(options)}`);
    await page.getByTestId('payment-link-option').filter({ hasText: l.on.name }).click();
    const anchors = await editor.locator('a').evaluateAll((as) => as.map((a) => ({ href: (a as unknown as { getAttribute(n: string): string | null }).getAttribute('href') ?? '', text: (a as unknown as { textContent: string | null }).textContent ?? '' })));
    expect.equal(anchors, [{ href: l.on.url, text: l.on.name }], 'in the email the name links to the link\'s page');
    await page.getByPlaceholder('Subject').fill('Your deposit');
    const mark = fake(h, 'email').sent.length;
    await page.getByTestId('composer-send').click({ timeout: 10_000 });
    const mail = await mailTo(h, mark, t.contact.email, page, 'the email with the payment link');
    expect.ok((mail.html ?? '').includes(`href="${l.on.url}"`) && (mail.html ?? '').includes(`>${l.on.name}</a>`), `the email's HTML links 'Kitchen deposit' to ${l.on.url}: ${(mail.html ?? '').slice(0, 400)}`);

    const smsPage = await opened(h, USER, `conversations/${sms.id}`);
    pages.push(smsPage);
    const box = smsPage.getByTestId('composer-body');
    expect.ok(await visible(box), 'the SMS reply box shows');
    await linkOptions(smsPage);
    await smsPage.getByTestId('payment-link-option').filter({ hasText: l.on.name }).click();
    expect.equal(await box.inputValue(), `${l.on.name}: ${l.on.url}`, 'in a text it goes in as "Name: address"');
  } finally {
    await closing(...pages);
  }
  await withRole(h, USER, without('conversations', []), async () => {
    let page: BrowserPage | undefined;
    try {
      page = await opened(h, USER, `conversations/${sms.id}`);
      expect.ok(await visible(page.getByTestId('composer-body')), `the reply box shows for a Role without Payments: ${await pageText(page)}`);
      await page.waitForTimeout(1_500);
      expect.equal(await page.getByTestId('payment-link-open').count(), 0, 'a Role that cannot read Payments has no payment link button');
    } finally {
      await closing(page);
    }
  });
  const comment = await writeIn(h, expect, 'facebook', { account: 'Acme Facebook page', from: handle('facebook'), body: unique('How much is the oak table?'), kind: 'comment', postId: `post-${handle()}` });
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, USER, `conversations/${comment.conversation.id}`);
    expect.ok(await visible(page.getByTestId('composer-body')), `the comment's reply box shows: ${await pageText(page)}`);
    await page.waitForTimeout(1_500);
    expect.equal(await page.getByTestId('payment-link-open').count(), 0, 'a reply to a social comment has no payment link button');
  } finally {
    await closing(page);
  }
}

async function emailSnippets(h: Harness, expect: Expect): Promise<void> {
  const name = `Welcome pack ${Date.now().toString(36)}`;
  const subject = `Welcome to Acme Furniture ${Date.now().toString(36)}`;
  const body = 'Hi {{contact.first_name|there}},\nThank you for choosing us.';
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, ADMIN, 'conversations/snippets');
    await page.getByTestId('snippet-new').click({ timeout: WAIT });
    await page.getByTestId('snippet-name').fill(name);
    expect.ok(await visible(page.getByTestId('snippet-subject'), 5_000), 'the snippet editor has a subject');
    await page.getByTestId('snippet-subject').fill(subject);
    await page.getByTestId('snippet-body').fill(body);
    await page.getByTestId('snippet-save').click();
    const row = page.getByTestId('snippet').filter({ hasText: name });
    expect.ok(await visible(row, 15_000), `the snippet is listed: ${await pageText(page)}`);
    const rowText = (await row.innerText()).replace(/\s+/g, ' ');
    expect.ok(rowText.includes('Email') && rowText.includes(subject), `it shows an Email badge and its subject: '${rowText}'`);
  } finally {
    await closing(page);
  }
  const t = await emailConversation(h, expect, 'Bob');
  try {
    page = await opened(h, USER, `conversations/${t.conversationId}`);
    const subjectBox = page.getByPlaceholder('Subject');
    expect.ok(await visible(editorOf(page)), `the formatting editor shows: ${await pageText(page)}`);
    await subjectBox.fill('');
    await page.getByTestId('snippets-open').click();
    await page.getByTestId('snippet-option').filter({ hasText: name }).click({ timeout: 10_000 });
    expect.equal(await subjectBox.inputValue(), subject, 'with no subject typed, the snippet gives its subject');
    await page.reload();
    await editorOf(page).waitFor({ state: 'visible', timeout: WAIT });
    await subjectBox.fill('About your order');
    await page.getByTestId('snippets-open').click();
    await page.getByTestId('snippet-option').filter({ hasText: name }).click({ timeout: 10_000 });
    expect.equal(await subjectBox.inputValue(), 'About your order', 'a subject typed first stays');
  } finally {
    await closing(page);
  }
  const users = await rest(h, USER).call('users.list', {});
  const own = expect.done<{ users: { id: string; email: string }[] }>(users, 'listing the Users').users.find((u) => u.id === userId(h, USER))?.email ?? '';
  expect.ok(own.includes('@'), `Sam has an address: ${own}`);
  try {
    page = await opened(h, USER, 'conversations/snippets');
    const row = page.getByTestId('snippet').filter({ hasText: name });
    expect.ok(await visible(row, 15_000), `the snippet is listed for Sam: ${await pageText(page)}`);
    const mark = fake(h, 'email').sent.length;
    await row.getByTestId('snippet-test').click();
    const toast = page.getByText(/Test sent to/);
    expect.ok(await visible(toast, 15_000), `a toast says the test went: ${await pageText(page)}`);
    expect.ok((await toast.innerText()).includes(own), `the toast names Sam's address ${own}: '${await toast.innerText()}'`);
    const mail = await poll(async () => fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(own)) ?? null, 'the test at the fake provider', 30_000);
    expect.equal(mail.subject, `[Test] ${subject}`, 'its subject is the snippet\'s, marked [Test]');
    expect.ok((mail.text ?? '').includes('Hi there,') && (mail.text ?? '').includes('Thank you for choosing us.'), `merge fields go as their fallbacks: ${JSON.stringify(mail.text)}`);
    expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => !m.to.includes(own)).length, 0, 'it goes to no one else');
  } finally {
    await closing(page);
  }
}

export const inboxScreens3 = {
  formattedReply,
  scriptLinkRefused,
  fieldsEmojiSnippet,
  mergeFieldKeepsCursor,
  mergeFieldKeepsCursorSms,
  plainBoxElsewhere,
  newMessageEmail,
  paymentLinks,
  emailSnippets,
} satisfies Record<string, (h: Harness, expect: Expect) => Promise<void>>;
