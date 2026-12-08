// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { ModelCall } from '../../tests/src/fakes-ai.ts';
import { answered, mark, placeSaid, script, sent } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { community, M, member, settle, type SignedIn } from '../_support/memberships.ts';
import { channelAccount, entriesOf, freshPhone, texted } from '../_support/messaging.ts';
import { C, cast, done, poll, rest, type Contact } from '../_support/steps.ts';

const USER = 'Sam';
const ACME_ADMIN = 'Acme Admin';
const WAIT = 20_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const addressOf = (street: string, postcode: string) => ({ lines: [street], city: 'Bristol', region: null, postalCode: postcode, country: 'GB' });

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

async function opened(h: Harness, where: string, as = USER) {
  const browser = await h.browser();
  const page = await browser.page({ as, subAccount: 'Acme' });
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
  return { page, asks, of: (tool: string) => asks.filter((a) => a.tool === tool).map((a) => a.input) };
}

const closing = async (page: BrowserPage | undefined): Promise<void> => {
  await page?.context().close().catch(() => undefined);
};

const part = (page: BrowserPage, box: string, name: string) => page.getByTestId(`${box}-${name}`);

async function write(expect: Expect, h: Harness, page: BrowserPage, box: string, opener: Locator, brief: string, answer: string): Promise<void> {
  await opener.click({ timeout: WAIT });
  expect.ok(await visible(part(page, box, 'panel')), `the Write with AI panel ${box} opens: ${await pageText(page)}`);
  script(h, [{ text: answer }]);
  await part(page, box, 'box-input').fill(brief);
  await page.keyboard.press('Enter');
  expect.ok(await visible(part(page, box, 'suggestion')), `${brief}: the suggestion shows (the panel says: ${JSON.stringify(await part(page, box, 'panel').innerText().catch(() => '(closed)')).slice(0, 400)})`);
  await part(page, box, 'insert').click({ timeout: WAIT });
  expect.ok(await hidden(part(page, box, 'panel'), 5_000), `Insert closes the panel ${box}`);
}

const given = (call: ModelCall | undefined): string => `${(call?.messages ?? []).map((x) => x.content).join('\n')}\n${call?.prompt ?? ''}`;
const userOf = (call: ModelCall | undefined): string => (call?.messages ?? []).filter((x) => x.role !== 'system').map((x) => x.content).join('\n');

async function holdsAddress(h: Harness, expect: Expect, contactId: string, street: string, postcode: string): Promise<void> {
  const read = await done(expect, rest(h, USER), C.ContactGet, { id: contactId }, 'reading the Contact back');
  expect.equal([read.address?.lines[0], read.address?.postalCode], [street, postcode], `guard: the Contact holds the seeded street and postcode: ${JSON.stringify(read.address)}`);
}

function forbidden(person: { email: string | null; phone: string | null }, street: string, postcode: string): string[] {
  const phone = person.phone ?? '';
  const digits = phone.replace(/\D/g, '');
  return [street, postcode, postcode.replace(/\s/g, ''), ...(person.email ? [person.email, person.email.split('@')[0] ?? person.email] : []), ...(phone ? [phone, digits, digits.slice(-10)] : [])].filter((v) => v.length >= 4);
}

function leaked(h: Harness, m: number, values: readonly string[]): string[] {
  const all = sent(h, m).map(given).join('\n');
  return [...values.filter((v) => all.toLowerCase().includes(v.toLowerCase())), ...(UUID.test(all) ? [`an id: ${all.match(UUID)?.[0] ?? ''}`] : [])];
}

const references = (ask: Record<string, unknown>): string[] => ['recordId', 'conversationId', 'reviewId', 'fileIds', 'images'].filter((k) => k in ask);

async function adaTexts(h: Harness, expect: Expect, body: string) {
  await funded(h, expect);
  await channelAccount(h, expect, 'Acme main number');
  const street = 'Flat 3, 27 Quayside Lane';
  const postcode = 'BS1 4DJ';
  const contact: Contact = await cast(h, expect, 'Ada Lovelace', { phone: freshPhone(), email: `ada.${Date.now().toString(36)}@example.com`, address: addressOf(street, postcode) });
  await holdsAddress(h, expect, contact.id, street, postcode);
  const { conversation } = await texted(h, expect, contact, body);
  return { contact, conversationId: conversation.id, secrets: forbidden(contact, street, postcode) };
}

async function snippetWritten(h: Harness, expect: Expect, brief: string, answer: string, secrets: readonly string[]) {
  const name = `Hold the item ${Date.now().toString(36)}`;
  const { page, of } = await opened(h, 'conversations/snippets', ACME_ADMIN);
  try {
    await page.getByTestId('snippet-new').click({ timeout: WAIT });
    const body = page.getByTestId('snippet-body');
    expect.ok(await visible(body), `the snippet dialog opens: ${await pageText(page)}`);
    await page.getByTestId('snippet-name').fill(name);
    const m = mark(h);
    await write(expect, h, page, 'snippet-write-ai', page.getByTestId('snippet-write-ai-open'), brief, answer);
    expect.equal(await body.inputValue(), answer, "the draft lands in the snippet's body, merge field as written");
    const ask = of('ai.text.draft').at(-1) ?? {};
    expect.equal([ask['action'], ask['brief'], ask['place']], ['draft', brief, { kind: 'snippet' }], `the box asks with the snippet's place and the brief alone: ${JSON.stringify(ask)}`);
    expect.equal(references(ask), [], `and with no reference to read: ${JSON.stringify(ask)}`);
    expect.equal(answered(h, m).length, 1, 'one model call');
    expect.ok(userOf(answered(h, m)[0]).includes(`Write this: ${brief}. ${placeSaid('snippet')}`), `the model is told the brief, then the snippet's place: ${userOf(answered(h, m)[0]).slice(0, 400)}`);
    expect.equal(leaked(h, m, secrets), [], "no street, postcode, phone, email or id reaches the model for the snippet's draft");
    await page.getByTestId('snippet-save').click({ timeout: WAIT });
    const saved = await poll(async () => {
      const got = await rest(h, ACME_ADMIN).call('conversations.snippets.list', {});
      const one = got.ok ? (got.data as { snippets: { id: string; name: string; body: string }[] }).snippets.find((x) => x.name === name) : undefined;
      return one ?? null;
    }, 'the snippet saved', WAIT);
    expect.equal(saved.body, answer, 'the snippet keeps the draft exactly');
    return { id: saved.id, name };
  } finally {
    await closing(page);
  }
}

async function snippetInReply(h: Harness, expect: Expect, conversationId: string, name: string, words: string) {
  const o = await opened(h, `conversations/${conversationId}`);
  const box = o.page.getByTestId('composer-body');
  expect.ok(await visible(box), `the reply box shows: ${await pageText(o.page)}`);
  await o.page.getByTestId('snippets-open').click({ timeout: WAIT });
  const option = o.page.getByTestId('snippet-option').filter({ hasText: name }).first();
  expect.ok(await visible(option), `the snippet is offered in the reply: ${await pageText(o.page)}`);
  await option.click({ timeout: WAIT });
  expect.equal(await box.inputValue(), words, "the snippet's words, as drafted, fill the reply");
  return { ...o, box };
}

async function textSent(h: Harness, expect: Expect, since: number, to: string, conversationId: string, holds: string) {
  const carried = await poll(async () => {
    const got = h.fakes.sms.sent.slice(since).filter((x) => x.to === to);
    return got.length > 0 ? got : null;
  }, `the text to ${to} at the carrier`, WAIT).catch(() => h.fakes.sms.sent.slice(since).filter((x) => x.to === to));
  const entry = (await entriesOf(h, expect, conversationId)).filter((e) => e.direction === 'outbound' && e.body.includes(holds)).at(-1);
  return { carried, entry };
}

const checks: AttackChecks = {
  "a community post written with the box and emailed to its Members: the draft lands in the post, the model gets only the place and the brief, and each Member's email carries the draft": async ({ h, expect }) => {
    await funded(h, expect);
    const group = await community(h, expect, 'Bayside Dental patients', { joinPolicy: 'open' });
    const channelId = group.channels[0]?.id;
    if (!channelId) throw new Error('the group has no channel');
    const people: { m: SignedIn; street: string; postcode: string }[] = [];
    for (const [i, [name, street, postcode]] of ([
      ['Ada Lovelace', 'Flat 3, 27 Quayside Lane', 'BS1 4DJ'],
      ['Bob', '81 Cumberland Wharf', 'BS8 2QT'],
    ] as const).entries()) {
      const m = await member(h, expect, name, { extra: { address: addressOf(street, postcode) }, open: i === 0 });
      await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joins the group`);
      await holdsAddress(h, expect, m.contact.id, street, postcode);
      people.push({ m, street, postcode });
    }
    const secrets = people.flatMap((p) => forbidden(p.m.contact, p.street, p.postcode));
    const emails = people.map((p) => (p.m.contact.email ?? '').toLowerCase());
    expect.ok(emails.every((e) => e !== ''), `guard: each Member has an email: ${JSON.stringify(emails)}`);
    const brief = 'Announce that we now open on Saturdays';
    const draft = 'Saturday opening hours\nFrom next week the clinic opens on Saturdays from nine to one.';
    const { page, of } = await opened(h, `memberships/communities/${group.id}`);
    try {
      const composer = page.getByTestId('post-composer');
      expect.ok(await visible(composer), `the post composer shows: ${await pageText(page)}`);
      const m = mark(h);
      await write(expect, h, page, 'community-post-write-ai', composer.getByTestId('community-post-write-ai-open'), brief, draft);
      expect.equal(await composer.getByTestId('post-body').inputValue(), draft, "the draft lands in the post's text");
      const ask = of('ai.text.draft').at(-1) ?? {};
      expect.equal([ask['action'], ask['brief'], ask['place']], ['draft', brief, { kind: 'community-post' }], `the box asks with the post's place and the brief alone: ${JSON.stringify(ask)}`);
      expect.equal(references(ask), [], `and with no reference to read: ${JSON.stringify(ask)}`);
      expect.equal(answered(h, m).length, 1, 'one model call');
      expect.ok(userOf(answered(h, m)[0]).includes(`Write this: ${brief}. ${placeSaid('communityPost')}`), `the model is told the brief, then the post's place: ${userOf(answered(h, m)[0]).slice(0, 400)}`);
      expect.equal(leaked(h, m, secrets), [], "no Member's street, postcode, phone or email, and no id, reaches the model");
      const mailMark = h.fakes.email.sent.length;
      await composer.locator('#post-email').click({ timeout: WAIT });
      await composer.getByTestId('post-send').click({ timeout: WAIT });
      const posted = await poll(async () => {
        const got = await rest(h, USER).call('memberships.posts.list', { channelId, limit: 10 });
        return got.ok ? ((got.data as { posts: { body: string }[] }).posts.find((p) => p.body === draft) ?? null) : null;
      }, 'the post saved', WAIT).catch(() => null);
      expect.ok(posted, `the post is saved with the draft as its text: ${await pageText(page)}`);
      const create = of('memberships.posts.create').at(-1) ?? {};
      expect.equal([create['body'], create['email']], [draft, true], `the page posts the draft and asks for it to be emailed: ${JSON.stringify(create)}`);
      const announced = () => h.fakes.email.sent.slice(mailMark).filter((x) => (x.text ?? '').includes('From next week the clinic opens on Saturdays'));
      await settle(h);
      await poll(async () => (announced().length >= emails.length ? true : null), "the Members' emails", 30_000).catch(() => null);
      expect.equal(sent(h, m).length, 1, 'posting and emailing it calls no model');
      const to = announced().flatMap((x) => x.to.map((t) => t.toLowerCase()));
      expect.equal([...to].sort(), [...emails].sort(), `each Member is emailed once (sent since: ${JSON.stringify(h.fakes.email.sent.slice(mailMark).map((x) => ({ to: x.to, subject: x.subject })))})`);
      for (const mail of announced()) {
        expect.ok((mail.text ?? '').includes(draft), `the email carries the drafted post whole: ${JSON.stringify(mail.text ?? '').slice(0, 400)}`);
        expect.equal(mail.subject, `${group.name}: Saturday opening hours`, "its subject is the group's name and the draft's first line");
      }
    } finally {
      await closing(page);
    }
  },

  "a snippet written with the box and used in a conversation reply: the draft lands in the snippet, the model gets only the place and the brief, picking and sending it calls no model, and the text sent carries the draft with its merge field filled": async ({ h, expect }) => {
    const t = await adaTexts(h, expect, 'Is the oak dresser in the window still for sale?');
    const brief = 'Thank them and say we hold an item for two days';
    const draft = 'Thanks for asking, {{contact.first_name}}. We can hold it for you for two days.';
    const snippet = await snippetWritten(h, expect, brief, draft, t.secrets);
    const m = mark(h);
    const carrierMark = h.fakes.sms.sent.length;
    const { page, box, of } = await snippetInReply(h, expect, t.conversationId, snippet.name, draft);
    try {
      await page.getByTestId('composer-send').click({ timeout: WAIT });
      expect.ok(await poll(async () => ((await box.inputValue()) === '' ? true : null), 'the reply box cleared', WAIT).catch(() => false), `the reply goes: ${await pageText(page)}`);
      const send = of('conversations.send').at(-1) ?? {};
      expect.equal([send['snippetId'], 'body' in send], [snippet.id, false], `the reply is sent as the snippet, so its merge fields fill: ${JSON.stringify(send)}`);
      const filled = 'Thanks for asking, Ada. We can hold it for you for two days.';
      const { carried, entry } = await textSent(h, expect, carrierMark, t.contact.phone ?? '-', t.conversationId, 'two days');
      expect.ok(entry?.body.includes(filled), `the conversation keeps the drafted words, her first name filled in: ${JSON.stringify(entry?.body)}`);
      expect.equal(carried.length, 1, 'one text reaches the carrier');
      expect.ok(carried[0]?.body.includes(filled) && !carried[0].body.includes('{{'), `the text Ada gets carries the draft, merge field filled: ${JSON.stringify(carried[0]?.body)}`);
      expect.equal(sent(h, m).length, 0, 'picking and sending the snippet calls no model');
    } finally {
      await closing(page);
    }
  },

  "a snippet in the reply rewritten with the reply's box: grounded in the conversation and the Contact, the model gets her first name and the words but no street, postcode, phone, email or id, and the text sent carries the rewrite": async ({ h, expect }) => {
    const t = await adaTexts(h, expect, 'Could I collect the walnut lamp on Friday?');
    const draft = 'Thanks for asking, {{contact.first_name}}. We can hold it for you for two days, and you can collect it any morning.';
    const snippet = await snippetWritten(h, expect, 'Say we hold an item for two days and collection is any morning', draft, t.secrets);
    const carrierMark = h.fakes.sms.sent.length;
    const { page, box, of } = await snippetInReply(h, expect, t.conversationId, snippet.name, draft);
    try {
      const m = mark(h);
      await page.getByTestId('composer-write-ai-open').click({ timeout: WAIT });
      expect.ok(await visible(part(page, 'composer-write-ai', 'panel')), `the reply's box opens: ${await pageText(page)}`);
      expect.ok(await visible(part(page, 'composer-write-ai', 'rewrites'), 5_000), 'with the snippet in the reply, the rewrites are offered');
      const shorter = 'Thanks, {{contact.first_name}}. We hold it two days; collect any morning.';
      script(h, [{ text: shorter }]);
      await part(page, 'composer-write-ai', 'shorter').click({ timeout: WAIT });
      expect.ok(await visible(part(page, 'composer-write-ai', 'suggestion')), `Shorter: the suggestion shows (the panel says: ${JSON.stringify(await part(page, 'composer-write-ai', 'panel').innerText().catch(() => '(closed)')).slice(0, 400)})`);
      await part(page, 'composer-write-ai', 'replace').click({ timeout: WAIT });
      expect.equal(await box.inputValue(), shorter, 'the rewrite lands in the reply in place of the snippet');
      const ask = of('ai.text.draft').at(-1) ?? {};
      expect.equal([ask['action'], ask['text'], ask['conversationId'], ask['recordId']], ['shorter', draft, t.conversationId, t.contact.id], `the reply's box rewrites the snippet's words by reference to the conversation and the Contact: ${JSON.stringify(ask)}`);
      const call = answered(h, m)[0];
      expect.equal(answered(h, m).length, 1, 'one model call');
      const user = userOf(call);
      expect.ok(user.includes('Ada') && user.includes('walnut lamp'), `guard: the model read the Contact by name and the conversation: ${user.slice(0, 600)}`);
      expect.equal(leaked(h, m, t.secrets), [], "none of Ada's street, postcode, phone or email, and no id, reaches the model");
      await page.getByTestId('composer-send').click({ timeout: WAIT });
      expect.ok(await poll(async () => ((await box.inputValue()) === '' ? true : null), 'the reply box cleared', WAIT).catch(() => false), `the reply goes: ${await pageText(page)}`);
      const send = of('conversations.send').at(-1) ?? {};
      expect.equal([send['body'], 'snippetId' in send], [shorter, false], `the rewritten reply is sent as its words, not as the snippet: ${JSON.stringify(send)}`);
      const filled = 'Thanks, Ada. We hold it two days; collect any morning.';
      const { carried, entry } = await textSent(h, expect, carrierMark, t.contact.phone ?? '-', t.conversationId, 'two days');
      expect.ok(entry?.body.includes(filled), `the conversation keeps the rewrite, her first name filled in: ${JSON.stringify(entry?.body)}`);
      expect.equal(carried.length, 1, 'one text reaches the carrier');
      expect.ok(carried[0]?.body.includes(filled) && !carried[0].body.includes('{{'), `the text Ada gets carries the rewrite, merge field filled: ${JSON.stringify(carried[0]?.body)}`);
    } finally {
      await closing(page);
    }
  },
};

export default checks;
