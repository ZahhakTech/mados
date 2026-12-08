// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { castAccount } from '../_support/channels.ts';
import { CAST_SENDER, SAM_MAILBOX, mailbox, mailToSam, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { KIM, USER, V, channelAccount, entriesOf, fresh, sms } from '../_support/messaging.ts';
import { ADMIN, done, poll, rest, userId, withRole } from '../_support/steps.ts';
import { person, talker } from '../conversations/people.ts';

interface Row {
  id: string;
  contactId: string;
  starred: boolean;
  status: string;
  unreadCount: number;
}
interface Listed {
  conversations: Row[];
  count: number;
  unreadTotal: number;
  views: { id: string; name: string; filter: Record<string, unknown>; unreadCount: number }[];
}

async function list(h: Harness, expect: Expect, who: string, input: Record<string, unknown>, what: string): Promise<Listed> {
  return expect.done<Listed>(await rest(h, who).call('conversations.list', { limit: 100, ...input }), what);
}

const ids = (l: Listed) => l.conversations.map((c) => c.id);

async function seen(h: Harness, expect: Expect, id: string, who = USER): Promise<Row> {
  return expect.done<Row>(await rest(h, who).call('conversations.get', { id, markRead: false }), `${who} reads the conversation without opening it`);
}

async function follow(h: Harness, expect: Expect, contactId: string, who: string): Promise<void> {
  expect.done(await rest(h, USER).call('records.followers.add', { recordId: contactId, userIds: [userId(h, who)] }), `${who} follows the Contact`);
}

async function falls(h: Harness, expect: Expect, id: string, who = USER): Promise<{ inbound: boolean; outbound: boolean }> {
  const inbound = ids(await list(h, expect, who, { filter: { lastDirection: 'inbound', status: 'open' } }, `${who} lists what waits on a reply`)).includes(id);
  const outbound = ids(await list(h, expect, who, { filter: { lastDirection: 'outbound', status: 'open' } }, `${who} lists what was answered`)).includes(id);
  return { inbound, outbound };
}

async function settle(h: Harness): Promise<void> {
  await h.engine?.settle();
  await h.dispatch?.settle();
  await h.engine?.settle();
}

async function within(ms: number, check: () => Promise<boolean>): Promise<boolean> {
  try {
    await poll(async () => ((await check()) ? true : null), 'the check', ms);
    return true;
  } catch {
    return false;
  }
}

async function inboxPage(h: Harness, path = ''): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', path ? `conversations/${path}` : 'conversations'));
  await page.getByTestId('conversation-row').first().waitFor({ state: 'visible', timeout: 30_000 });
  return page;
}

async function rowIds(page: BrowserPage): Promise<string[]> {
  const hrefs = (await page.evaluate(`[...document.querySelectorAll('[data-testid="conversation-row"]')].map((r) => r.getAttribute('href') || '')`)) as string[];
  return hrefs.map((href) => href.split('/').pop() ?? '');
}

async function rowsBecome(page: BrowserPage, expected: readonly string[], ms = 15_000): Promise<string[]> {
  const want = [...expected].sort().join(',');
  let last: string[] = [];
  await within(ms, async () => {
    last = await rowIds(page);
    return [...last].sort().join(',') === want;
  });
  return last;
}

const openId = (page: BrowserPage) => /\/conversations\/([^/?#]+)/.exec(page.url())?.[1] ?? null;

async function blur(page: BrowserPage): Promise<void> {
  await page.evaluate('document.activeElement && typeof document.activeElement.blur === "function" && document.activeElement.blur()');
}

async function opens(page: BrowserPage, id: string, ms = 10_000): Promise<string | null> {
  await within(ms, async () => openId(page) === id);
  return openId(page);
}

const testIdOfFocus = async (page: BrowserPage): Promise<string | null> =>
  (await page.evaluate('document.activeElement ? (document.activeElement.getAttribute("data-testid") || document.activeElement.tagName) : null')) as string | null;

async function threeTalkers(h: Harness, expect: Expect) {
  const a = await talker(h, expect, 'Ada Lovelace', fresh('Can I move my cleaning to Friday'));
  const b = await talker(h, expect, 'Bob', fresh('Is the shop open on Sunday'));
  const c = await talker(h, expect, 'Cy', fresh('Do you take card payments'));
  return [a, b, c] as const;
}

const starShown = (page: BrowserPage, id: string) =>
  page.locator('li', { has: page.locator(`a[data-testid="conversation-row"][href$="/${id}"]`) }).getByTestId('conversation-star').getAttribute('aria-pressed', { timeout: 2_000 }).catch(() => null);

const rowShown = async (page: BrowserPage, id: string) => (await rowIds(page)).includes(id);

function listAfter(page: BrowserPage, tool: string, ms = 15_000): Promise<boolean> {
  const path = `/${tool.split('.').join('/')}`;
  return new Promise((resolve) => {
    let changed = false;
    const timer = setTimeout(() => done(false), ms);
    function done(value: boolean) {
      clearTimeout(timer);
      page.off('response', on);
      resolve(value);
    }
    function on(response: { url(): string; request(): { method(): string } }) {
      const url = response.url();
      if (!changed && response.request().method() === 'POST' && url.includes(path)) changed = true;
      else if (changed && response.request().method() === 'GET' && url.includes('/conversations/list')) done(true);
    }
    page.on('response', on);
  });
}

async function statusFilter(page: BrowserPage, label: string): Promise<void> {
  await page.getByTestId('inbox-filters').click();
  await page.getByTestId('filter-status').click();
  await page.getByRole('option', { name: label, exact: true }).click();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
}

const checks: AttackChecks = {
  async 'followed lists only the Contacts the caller follows'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Do you have a table for four'));
    const bob = await talker(h, expect, 'Bob', fresh('My invoice looks wrong'));
    const cy = await talker(h, expect, 'Cy', fresh('Can I bring my dog'));
    await follow(h, expect, ada.contact.id, USER);
    await follow(h, expect, bob.contact.id, KIM);
    const samFollows = await list(h, expect, USER, { filter: { followed: true } }, 'Sam lists what he follows');
    expect.ok(ids(samFollows).includes(ada.conversation.id), "Ada's conversation shows in Sam's followed list");
    expect.ok(!ids(samFollows).includes(bob.conversation.id), "Bob's, which only Kim follows, does not");
    expect.ok(!ids(samFollows).includes(cy.conversation.id), "Cy's, which nobody follows, does not");
    expect.equal(samFollows.count, samFollows.conversations.length, 'the count is the rows (all on one page)');
    const samNot = await list(h, expect, USER, { filter: { followed: false } }, 'Sam lists what he does not follow');
    expect.ok(!ids(samNot).includes(ada.conversation.id), "Ada's is not among what Sam does not follow");
    expect.ok(ids(samNot).includes(bob.conversation.id) && ids(samNot).includes(cy.conversation.id), "Bob's and Cy's are");
    const all = await list(h, expect, USER, {}, 'Sam lists everything');
    expect.equal(samFollows.count + samNot.count, all.count, 'followed and not followed split the whole inbox');
    const kimFollows = await list(h, expect, KIM, { filter: { followed: true } }, 'Kim lists what she follows');
    expect.ok(ids(kimFollows).includes(bob.conversation.id) && !ids(kimFollows).includes(ada.conversation.id), "Kim's followed list has Bob's and not Ada's");
  },

  async 'followed shows an assigned-only Role nothing it could not see before'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Is my order shipped'));
    const bob = await talker(h, expect, 'Bob', fresh('Need a quote for a fence'));
    const cy = await talker(h, expect, 'Cy', fresh('Please call me back'));
    await follow(h, expect, ada.contact.id, USER);
    await follow(h, expect, cy.contact.id, KIM);
    await withRole(h, KIM, 'assigned', async () => {
      const plain = await list(h, expect, KIM, {}, 'Kim, on an assigned-only Role, lists her inbox');
      const yes = await list(h, expect, KIM, { filter: { followed: true } }, 'Kim lists what she follows');
      const no = await list(h, expect, KIM, { filter: { followed: false } }, 'Kim lists what she does not follow');
      const allowed = new Set(ids(plain));
      for (const [l, what] of [[yes, 'followed'], [no, 'not followed']] as const) {
        expect.ok(ids(l).every((id) => allowed.has(id)), `the ${what} list holds only conversations her plain inbox shows`);
        expect.ok(!ids(l).includes(ada.conversation.id) && !ids(l).includes(bob.conversation.id), `the ${what} list holds neither Ada's (Sam follows her) nor Bob's`);
      }
      expect.ok(ids(yes).includes(cy.conversation.id), "Cy's, whom she follows, shows in her followed list");
      expect.equal(yes.count + no.count, plain.count, 'the two counts add up to what she sees');
      const unreadNo = await list(h, expect, KIM, { filter: { followed: false, unread: true } }, 'Kim lists unread she does not follow');
      expect.ok(unreadNo.count <= plain.unreadTotal, 'the unread count of the filter is within what she sees');
    });
  },

  async 'lastDirection follows who wrote last, and a comment changes nothing'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Are you open late on Thursday'));
    expect.equal(await falls(h, expect, ada.conversation.id), { inbound: true, outbound: false }, "Ada's text in waits on a reply");
    await sms(h, expect, ada.contact.id, fresh('Yes, until 9pm'));
    expect.equal(await falls(h, expect, ada.conversation.id), { inbound: false, outbound: true }, "Sam's reply answers it");
    const bob = await talker(h, expect, 'Bob', fresh('Can you fix a leaking tap today'));
    expect.done(await rest(h, USER).call('conversations.comments.add', { conversationId: bob.conversation.id, body: 'Kim, can you take this one?', mentionIds: [] }), 'Sam comments on it');
    expect.equal(await falls(h, expect, bob.conversation.id), { inbound: true, outbound: false }, "Bob's conversation still waits on a reply after the comment");
    expect.equal(await falls(h, expect, bob.conversation.id, KIM), { inbound: true, outbound: false }, 'and so for Kim');
  },

  async 'lastDirection: a scheduled reply, then cancelled, leaves the conversation waiting'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('When can I pick up my keys'));
    const main = await channelAccount(h, expect, 'Acme main number');
    const later = new Date(h.clock.now() + 3 * 3_600_000).toISOString();
    const scheduled = expect.done<{ id: string; status: string }>(
      await rest(h, USER).call('conversations.send', { conversationId: ada.conversation.id, channel: 'sms', channelAccountId: main.id, body: fresh('Any time after 2pm'), scheduledAt: later }),
      'Sam schedules a reply for three hours from now',
    );
    expect.equal(scheduled.status, 'scheduled', 'it is scheduled');
    expect.done(await rest(h, USER).call('conversations.scheduled.cancel', { messageId: scheduled.id }), 'Sam cancels it');
    expect.equal(await falls(h, expect, ada.conversation.id), { inbound: true, outbound: false }, 'the conversation still waits on a reply: nothing was sent');
  },

  async 'lastDirection: a reply scheduled for later leaves the conversation waiting until it goes'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Is my car ready'));
    const main = await channelAccount(h, expect, 'Acme main number');
    const later = new Date(h.clock.now() + 3 * 3_600_000).toISOString();
    expect.done(await rest(h, USER).call('conversations.send', { conversationId: ada.conversation.id, channel: 'sms', channelAccountId: main.id, body: fresh('It will be ready at 5pm'), scheduledAt: later }), 'Sam schedules a reply');
    expect.equal(await falls(h, expect, ada.conversation.id), { inbound: true, outbound: false }, 'the conversation still waits on a reply while the reply waits to go');
  },

  async "lastDirection: a private mailbox's synced mail changes no one else's lists"({ h, expect }) {
    await sender(h, expect);
    await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your booking'), body: 'Your table is booked for 7pm.' }, 'the Admin emails Ada from hello@');
    const id = sent.conversationId;
    for (const who of [KIM, ADMIN]) expect.equal(await falls(h, expect, id, who), { inbound: false, outbound: true }, `for ${who}, the Admin's email answered last`);
    const subject = fresh('Can we make it 8pm');
    const mine = await mailToSam(h, expect, ada.id, ada.email ?? '', subject);
    expect.equal(mine.conversation.id, id, "Ada's mail to Sam's Gmail joins her email conversation (else this check proves nothing)");
    for (const who of [KIM, ADMIN, USER]) expect.equal(await falls(h, expect, id, who), { inbound: false, outbound: true }, `for ${who}, Sam's private mail moves nothing: still answered`);
  },

  async 'saved views keep followed and lastDirection and count their unread'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Do you deliver to Leeds'));
    const bob = await talker(h, expect, 'Bob', fresh('Can I change my order'));
    await follow(h, expect, ada.contact.id, USER);
    await sms(h, expect, bob.contact.id, fresh('Yes, what would you like'));
    const stamp = Date.now().toString(36);
    for (const [name, filter] of [
      [`Followed ${stamp}`, { followed: true }],
      [`Waiting ${stamp}`, { lastDirection: 'inbound' }],
      [`Answered ${stamp}`, { lastDirection: 'outbound' }],
    ] as const) {
      const view = expect.done<{ id: string; filter: Record<string, unknown> }>(await rest(h, USER).call('conversations.views.save', { name, filter }), `Sam saves '${name}'`);
      expect.equal(view.filter, filter, `'${name}' keeps its filter`);
      const byView = await list(h, expect, USER, { viewId: view.id }, `Sam opens '${name}'`);
      const byFilter = await list(h, expect, USER, { filter }, `Sam lists by '${name}''s filter`);
      expect.equal([...ids(byView)].sort(), [...ids(byFilter)].sort(), `'${name}' lists what its filter lists`);
      const listed = byView.views.find((v) => v.id === view.id);
      expect.equal(listed?.filter, filter, `'${name}' comes back with its filter`);
      const unread = await list(h, expect, USER, { filter: { ...filter, unread: true } }, `Sam counts unread by '${name}''s filter`);
      expect.equal(listed?.unreadCount, unread.count, `'${name}''s unread count follows its filter`);
    }
    const views = (await list(h, expect, USER, { limit: 1 }, 'Sam reads his views')).views;
    const followed = views.find((v) => v.name === `Followed ${stamp}`);
    expect.ok(followed !== undefined, 'the followed view is listed');
    const viewed = await list(h, expect, USER, { viewId: followed?.id }, 'Sam opens the followed view');
    expect.ok(ids(viewed).includes(ada.conversation.id) && !ids(viewed).includes(bob.conversation.id), 'the followed view has Ada and not Bob');
    const answered = views.find((v) => v.name === `Answered ${stamp}`);
    const answeredList = await list(h, expect, USER, { viewId: answered?.id }, 'Sam opens the answered view');
    expect.ok(ids(answeredList).includes(bob.conversation.id) && !ids(answeredList).includes(ada.conversation.id), 'the answered view has Bob and not Ada');
    const before = followed?.unreadCount ?? 0;
    expect.ok((await seen(h, expect, ada.conversation.id)).unreadCount > 0, "Ada's is unread");
    expect.done(await rest(h, USER).call('conversations.mark-read', { ids: [ada.conversation.id] }), "Sam reads Ada's");
    const after = (await list(h, expect, USER, { limit: 1 }, 'Sam reads his views again')).views.find((v) => v.id === followed?.id)?.unreadCount;
    expect.equal(after, before - 1, "the followed view's unread count drops by one");
  },

  async "a shared followed view follows whoever opens it"({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Can I add a guest to my booking'));
    const bob = await talker(h, expect, 'Bob', fresh('Is the boiler service due'));
    await follow(h, expect, ada.contact.id, USER);
    await follow(h, expect, bob.contact.id, KIM);
    const name = `Followed, shared ${Date.now().toString(36)}`;
    const view = expect.done<{ id: string }>(await rest(h, USER).call('conversations.views.save', { name, filter: { followed: true } }), `Sam saves '${name}'`);
    expect.done(await rest(h, USER).call('conversations.views.share', { id: view.id, with: 'sub-account' }), 'Sam shares it with Acme');
    const kims = await list(h, expect, KIM, { viewId: view.id }, 'Kim opens the shared view');
    expect.ok(ids(kims).includes(bob.conversation.id), "Kim sees Bob's, whom she follows");
    expect.ok(!ids(kims).includes(ada.conversation.id), "Kim does not see Ada's, whom only Sam follows");
    const hers = await list(h, expect, KIM, { filter: { followed: true, unread: true } }, 'Kim counts unread she follows');
    expect.equal(kims.views.find((v) => v.id === view.id)?.unreadCount, hers.count, "the shared view's unread count, for Kim, is her own");
    await withRole(h, KIM, 'assigned', async () => {
      const plain = new Set(ids(await list(h, expect, KIM, {}, 'Kim, on an assigned-only Role, lists her inbox')));
      const viewed = await list(h, expect, KIM, { viewId: view.id }, 'Kim opens the shared view on that Role');
      expect.ok(ids(viewed).every((id) => plain.has(id)), 'the view lists only what her plain inbox shows');
      expect.ok(!ids(viewed).includes(ada.conversation.id), "and never Ada's");
    });
  },

  async "followed over MCP, by an assistant acting for Sam, lists Sam's follows"({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Do you sell gift cards'));
    await follow(h, expect, ada.contact.id, USER);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const theirs = expect.done<Listed>(await assistant.call('conversations.list', { filter: { followed: true }, limit: 100 }), "Sam's assistant lists followed over MCP");
    const sams = await list(h, expect, USER, { filter: { followed: true } }, 'Sam lists followed over REST');
    expect.equal([...ids(theirs)].sort(), [...ids(sams)].sort(), "the assistant's followed list is Sam's");
    const waiting = expect.done<Listed>(await assistant.call('conversations.list', { filter: { lastDirection: 'inbound' }, limit: 100 }), "Sam's assistant lists what waits over MCP");
    expect.ok(ids(waiting).includes(ada.conversation.id), "and lastDirection over MCP finds Ada's waiting");
  },

  async "lastDirection: Sam's private mailbox answering moves nothing Kim cannot see"({ h, expect }) {
    const from = await sender(h, expect);
    await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const subject = fresh('Your order');
    const mark = fake(h, 'email').sent.length;
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject, body: 'Your order is on its way.' }, 'the Admin emails Ada from hello@');
    const id = sent.conversationId;
    const mail = await poll(async () => fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(ada.email ?? '')) ?? null, 'the email at the fake provider');
    const replyTo = mail.replyTo ?? sent.replyTo ?? `reply@${from.replyDomain}`;
    const back = `Re: ${subject}`;
    const got = await fake(h, 'email').receive({ from: ada.email ?? '', to: [replyTo], subject: back, text: 'It has not arrived yet.' });
    expect.ok(got.status >= 200 && got.status < 300, `the receiver takes Ada's reply (status ${got.status})`);
    await poll(async () => ((await entriesOf(h, expect, id, KIM)).some((m) => m.direction === 'inbound' && m.subject === back) ? true : null), "Ada's reply for Kim", 30_000);
    expect.equal(await falls(h, expect, id, KIM), { inbound: true, outbound: false }, 'for Kim, it waits on a reply');
    const written = fresh('Sorry, I will check with the courier');
    await fake(h, 'gmail').write(SAM_MAILBOX, { to: ada.email ?? '', subject: written, text: written });
    await poll(async () => ((await entriesOf(h, expect, id, USER)).some((m) => m.subject === written) ? true : null), "Sam's Gmail answer synced for Sam", 60_000);
    expect.equal(await falls(h, expect, id, KIM), { inbound: true, outbound: false }, "for Kim, Sam's mail written in Gmail moves nothing: it still waits");
    const inApp = fresh('The courier says Friday');
    const reply = expect.done<{ id: string; mailboxId?: string | null }>(await rest(h, USER).call('conversations.send', { conversationId: id, channel: 'email', subject: back, body: inApp }), 'Sam answers in the app');
    await settle(h);
    const kimSees = (await entriesOf(h, expect, id, KIM)).some((m) => m.id === reply.id);
    const kimFalls = await falls(h, expect, id, KIM);
    expect.equal(kimFalls, kimSees ? { inbound: false, outbound: true } : { inbound: true, outbound: false }, `for Kim, Sam's in-app answer (through mailbox ${reply.mailboxId ?? 'none'}, ${kimSees ? 'which she sees' : 'which she does not see'}) puts the conversation where her own view of it says`);
  },

  async 'the web inbox lists Followed by me'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Is there parking nearby'));
    await talker(h, expect, 'Bob', fresh('Can I book for Saturday'));
    await follow(h, expect, ada.contact.id, USER);
    const want = ids(await list(h, expect, USER, { filter: { followed: true, status: 'open' }, limit: 50 }, 'Sam lists what he follows'));
    const page = await inboxPage(h);
    await page.getByTestId('inbox-views').click();
    const item = page.getByTestId('scope-followed');
    expect.ok(await item.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), 'the views menu offers scope-followed');
    expect.ok((await item.innerText()).includes('Followed by me'), `it reads "Followed by me": '${await item.innerText()}'`);
    await item.click();
    const rows = await rowsBecome(page, want);
    expect.equal([...rows].sort(), [...want].sort(), 'the inbox lists exactly what Sam follows');
  },

  async 'the web inbox filters by Last message'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Can I pay by bank transfer'));
    const bob = await talker(h, expect, 'Bob', fresh('Is my repair done'));
    await sms(h, expect, bob.contact.id, fresh('Yes, ready to collect'));
    const waiting = ids(await list(h, expect, USER, { filter: { lastDirection: 'inbound', status: 'open' }, limit: 50 }, 'Sam lists what waits'));
    const answered = ids(await list(h, expect, USER, { filter: { lastDirection: 'outbound', status: 'open' }, limit: 50 }, 'Sam lists what was answered'));
    expect.ok(waiting.includes(ada.conversation.id) && answered.includes(bob.conversation.id), 'the tool sorts Ada into waiting and Bob into answered');
    const page = await inboxPage(h);
    for (const [label, want] of [['Waiting on a reply', waiting], ['Answered by us', answered]] as const) {
      await page.getByTestId('inbox-filters').click();
      const select = page.getByTestId('filter-last-direction');
      expect.ok(await select.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), 'the Filters popover has the Last message select');
      await select.click();
      await page.getByRole('option', { name: label }).click();
      await page.keyboard.press('Escape');
      const rows = await rowsBecome(page, want);
      expect.equal([...rows].sort(), [...want].sort(), `"${label}" lists what the tool lists`);
    }
  },

  async 'Up and Down open the previous and next conversation'({ h, expect }) {
    await threeTalkers(h, expect);
    const page = await inboxPage(h);
    const rows = await rowIds(page);
    expect.ok(rows.length >= 3, 'the list has three rows at least');
    const [first, second, third] = rows as [string, string, string];
    await page.getByTestId('conversation-row').nth(1).click();
    expect.equal(await opens(page, second), second, 'clicking the second row opens it');
    await blur(page);
    await page.keyboard.press('ArrowDown');
    expect.equal(await opens(page, third), third, 'ArrowDown opens the third');
    await blur(page);
    await page.keyboard.press('ArrowUp');
    expect.equal(await opens(page, second), second, 'ArrowUp opens the second again');
    await blur(page);
    await page.keyboard.press('ArrowUp');
    expect.equal(await opens(page, first), first, 'ArrowUp again opens the first');
  },

  async '/ focuses the search box and Enter the reply box'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const page = await inboxPage(h, cy.conversation.id);
    await page.getByTestId('composer-body').waitFor({ state: 'visible', timeout: 30_000 });
    await blur(page);
    await page.keyboard.press('/');
    expect.equal(await testIdOfFocus(page), 'inbox-search', '/ focuses the search box');
    expect.equal(await page.getByTestId('inbox-search').inputValue(), '', 'and types no slash into it');
    await blur(page);
    await page.keyboard.press('Enter');
    expect.equal(await testIdOfFocus(page), 'composer-body', 'Enter focuses the reply box');
  },

  async 'Alt+S stars and unstars the open conversation'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    expect.equal((await seen(h, expect, id)).starred, false, 'it starts unstarred');
    await blur(page);
    await page.keyboard.press('Alt+KeyS');
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).starred), 'Alt+S stars it');
    expect.ok(await within(15_000, async () => (await starShown(page, id)) === 'true'), 'the row shows it starred');
    await blur(page);
    await page.keyboard.press('Alt+KeyS');
    expect.ok(await within(10_000, async () => !(await seen(h, expect, id)).starred), 'Alt+S again unstars it');
  },

  async 'Alt+U marks the open conversation unread and it stays unread'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).unreadCount === 0), 'opening it reads it');
    const asked = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/conversations/mark-unread') && (r.postData() ?? '').includes(id), { timeout: 10_000 }).then(
      async (r) => (await r.response())?.status() ?? 0,
      () => -1,
    );
    await blur(page);
    await page.keyboard.press('Alt+KeyU');
    const status = await asked;
    expect.ok(status >= 200 && status < 300, `Alt+U sends conversations.mark-unread for the open conversation and it succeeds (status ${status}; -1 is none sent)`);
    await page.waitForTimeout(3_000);
    expect.ok((await seen(h, expect, id)).unreadCount > 0, 'it is still unread three seconds later, the conversation still open');
  },

  async 'Alt+R marks the open conversation read'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    await page.getByTestId('composer-body').waitFor({ state: 'visible', timeout: 30_000 });
    const asked = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/conversations/mark-read') && (r.postData() ?? '').includes(id), { timeout: 10_000 }).then(
      async (r) => (await r.response())?.status() ?? 0,
      () => -1,
    );
    await blur(page);
    await page.keyboard.press('Alt+KeyR');
    const status = await asked;
    expect.ok(status >= 200 && status < 300, `Alt+R sends conversations.mark-read for the open conversation and it succeeds (status ${status}; -1 is none sent)`);
    expect.equal((await seen(h, expect, id)).unreadCount, 0, 'it is read');
  },

  async 'Alt+E closes the open conversation'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    expect.equal((await seen(h, expect, id)).status, 'open', 'it starts open');
    await blur(page);
    await page.keyboard.press('Alt+KeyE');
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).status === 'closed'), 'Alt+E closes it');
  },

  async 'Alt+E reopens the open conversation while closed ones are listed'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    await statusFilter(page, 'Any status');
    expect.ok(await within(15_000, () => rowShown(page, id)), 'the conversation is listed under Any status');
    const caught = listAfter(page, 'conversations.update');
    await blur(page);
    await page.keyboard.press('Alt+KeyE');
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).status === 'closed'), 'Alt+E closes it');
    expect.ok(await caught, 'the list is read again after the change');
    expect.ok(await rowShown(page, id), 'it is still listed, closed, under Any status');
    const posts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('/conversations/update')) posts.push(r.postData() ?? '');
    });
    await blur(page);
    await page.keyboard.press('Alt+KeyE');
    const reopened = await within(10_000, async () => (await seen(h, expect, id)).status === 'open');
    const focus = await page.evaluate('document.activeElement ? document.activeElement.tagName + "/" + (document.activeElement.getAttribute("data-testid") || "") : null');
    expect.ok(reopened, `Alt+E again reopens it (updates sent after the second press: ${JSON.stringify(posts)}; focus ${String(focus)})`);
  },

  async 'Alt+E reopens the open conversation from the default inbox'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    await page.getByTestId('composer-body').waitFor({ state: 'visible', timeout: 30_000 });
    await blur(page);
    await page.keyboard.press('Alt+KeyE');
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).status === 'closed'), 'Alt+E closes it');
    expect.ok(await within(15_000, async () => !(await rowShown(page, id))), 'its row leaves the list of open conversations');
    expect.equal(openId(page), id, 'the conversation is still the one open on screen');
    await blur(page);
    await page.keyboard.press('Alt+KeyE');
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).status === 'open'), 'Alt+E again reopens the conversation open on screen');
  },

  async 'no inbox key acts while typing in a field or with a popover open'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    const search = page.getByTestId('inbox-search');
    await search.click();
    await page.keyboard.type('a/b');
    expect.equal(await search.inputValue(), 'a/b', 'a slash typed in the search box is typed');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Alt+KeyS');
    await page.keyboard.press('Alt+KeyE');
    await page.waitForTimeout(1_500);
    expect.equal(openId(page), id, 'ArrowDown in the search box opens nothing else');
    const after = await seen(h, expect, id);
    expect.equal([after.starred, after.status], [false, 'open'], 'Alt+S and Alt+E in the search box change nothing');
    await search.fill('');
    await blur(page);
    await page.getByTestId('inbox-filters').click();
    await page.getByTestId('filter-last-direction').waitFor({ state: 'visible', timeout: 10_000 });
    await page.keyboard.press('Alt+KeyS');
    await page.keyboard.press('Alt+KeyE');
    await page.waitForTimeout(1_500);
    const open = await seen(h, expect, id);
    expect.equal([open.starred, open.status], [false, 'open'], 'Alt+S and Alt+E with the Filters popover open change nothing');
    expect.equal(openId(page), id, 'the same conversation is open');
    await page.keyboard.press('Escape');
    await page.getByTestId('composer-body').click();
    expect.done(await rest(h, USER).call('conversations.mark-read', { ids: [id] }), 'it is read');
    await page.keyboard.press('Alt+KeyU');
    await page.waitForTimeout(1_500);
    expect.equal((await seen(h, expect, id)).unreadCount, 0, 'Alt+U in the reply box changes nothing');
  },

  async 'no inbox key acts with a dialog or a menu open'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    await page.getByTestId('composer-body').waitFor({ state: 'visible', timeout: 30_000 });
    for (const [what, opener] of [['the New message dialog', 'new-message-open'], ['the views menu', 'inbox-views']] as const) {
      await blur(page);
      await page.getByTestId(opener).click();
      await page.locator('[role="dialog"], [role="menu"]').first().waitFor({ state: 'visible', timeout: 10_000 });
      await page.keyboard.press('Alt+KeyS');
      await page.keyboard.press('Alt+KeyE');
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(1_500);
      const now = await seen(h, expect, id);
      expect.equal([now.starred, now.status], [false, 'open'], `Alt+S and Alt+E with ${what} open change nothing`);
      expect.equal(openId(page), id, `ArrowDown with ${what} open opens no other conversation`);
      const open = page.locator('[role="dialog"]:visible, [role="menu"]:visible, [role="listbox"]:visible');
      let closed = false;
      for (let press = 0; press < 3 && !closed; press++) {
        await page.keyboard.press('Escape');
        closed = await within(3_000, async () => (await open.count()) === 0);
      }
      const left = closed
        ? []
        : await open.evaluateAll((all) =>
            all.map((el) => {
              const at = el as unknown as { getAttribute(n: string): string | null };
              return `${at.getAttribute('role') ?? ''}:${at.getAttribute('data-testid') ?? ''}`;
            }),
          );
      expect.ok(closed, `Escape, pressed up to three times, closes ${what} (still open: ${left.join(', ')}; focus on ${await testIdOfFocus(page)})`);
    }
  },

  async 'Enter on the focused Close button closes the conversation'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const id = cy.conversation.id;
    const page = await inboxPage(h, id);
    await page.getByTestId('composer-body').waitFor({ state: 'visible', timeout: 30_000 });
    const close = page.getByTestId('close-conversation');
    await close.focus();
    expect.equal(await testIdOfFocus(page), 'close-conversation', 'the Close button holds focus');
    await page.keyboard.press('Enter');
    expect.ok(await within(10_000, async () => (await seen(h, expect, id)).status === 'closed'), 'Enter on it closes the conversation');
    expect.ok((await testIdOfFocus(page)) !== 'composer-body', 'the reply box does not take focus');
  },

  async 'Enter on the focused Unread tab opens it'({ h, expect }) {
    const [, , cy] = await threeTalkers(h, expect);
    const page = await inboxPage(h, cy.conversation.id);
    await page.getByTestId('composer-body').waitFor({ state: 'visible', timeout: 30_000 });
    const tab = page.getByTestId('inbox-tab-unread');
    expect.equal(await tab.getAttribute('aria-pressed'), 'false', 'the Unread tab starts unpressed');
    await tab.focus();
    await page.keyboard.press('Enter');
    expect.ok(await within(10_000, async () => (await tab.getAttribute('aria-pressed')) === 'true'), 'Enter on it opens the Unread tab');
    expect.ok((await testIdOfFocus(page)) !== 'composer-body', 'the reply box does not take focus');
  },

  async 'ArrowDown after clicking a row opens the next conversation'({ h, expect }) {
    await threeTalkers(h, expect);
    const page = await inboxPage(h);
    const rows = await rowIds(page);
    const [, second, third] = rows as [string, string, string];
    await page.getByTestId('conversation-row').nth(1).click();
    expect.equal(await opens(page, second), second, 'clicking the second row opens it');
    await page.keyboard.press('ArrowDown');
    expect.equal(await opens(page, third), third, 'ArrowDown, the clicked row still focused, opens the third');
  },

  async 'on a touch device Enter in a text reply starts a new line'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('Do you open on bank holidays'));
    const id = ada.conversation.id;
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' });
    await page.goto(browser.path('Acme', `conversations/${id}`));
    const box = page.getByTestId('composer-body');
    await box.waitFor({ state: 'visible', timeout: 30_000 });
    const pointer = (await page.evaluate('[matchMedia("(pointer: coarse)").matches, matchMedia("(pointer: fine)").matches]')) as [boolean, boolean];
    expect.equal(pointer, [true, false], 'the page sees a coarse pointer and no fine one');
    const first = fresh('Yes, 10am to 4pm');
    await box.focus();
    await page.keyboard.type(first);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Happy holidays');
    expect.equal(await box.inputValue(), `${first}\nHappy holidays`, 'Enter starts a new line in the reply box');
    await page.waitForTimeout(2_000);
    const outbound = (await entriesOf(h, expect, id)).filter((m) => m.direction === 'outbound' && (m.body ?? '').includes(first));
    expect.equal(outbound.length, 0, 'nothing is sent on Enter');
  },

  async 'Enter sends a text reply and Shift+Enter starts a new line'({ h, expect }) {
    const ada = await talker(h, expect, 'Ada Lovelace', fresh('What time do you open tomorrow'));
    const id = ada.conversation.id;
    const page = await inboxPage(h, id);
    const box = page.getByTestId('composer-body');
    await box.waitFor({ state: 'visible', timeout: 30_000 });
    const first = fresh('We open at 8am');
    await box.click();
    await page.keyboard.type(first);
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('See you then');
    expect.equal(await box.inputValue(), `${first}\nSee you then`, 'Shift+Enter starts a new line in the reply box');
    await page.waitForTimeout(1_000);
    const outbound = async () => (await entriesOf(h, expect, id)).filter((m) => m.direction === 'outbound' && (m.body ?? '').includes(first));
    expect.equal((await outbound()).length, 0, 'nothing is sent on Shift+Enter');
    await page.keyboard.press('Enter');
    expect.ok(await within(15_000, async () => (await outbound()).length === 1), `Enter sends the reply (the page reads: ${await page.getByTestId('send-refused').innerText().catch(() => 'no refusal')})`);
    const sent = (await outbound())[0];
    expect.ok((sent?.body ?? '').includes('See you then'), 'with both lines');
    expect.ok(await within(5_000, async () => (await box.inputValue()) === ''), 'the reply box empties');
  },

  async 'Enter sends a live chat reply'({ h, expect }) {
    await castAccount(h, expect, 'Acme chat widget');
    const chat = fake(h, 'chat');
    const visitor = await chat.open('Acme chat widget');
    const said = fresh('Do you have this jacket in blue');
    await chat.write(visitor, said);
    const conversation = await poll(async () => {
      const l = await list(h, expect, USER, { filter: { channel: 'live-chat' }, limit: 50 }, 'Sam lists the chats');
      for (const c of l.conversations) {
        if ((await entriesOf(h, expect, c.id)).some((m) => m.body === said)) return c;
      }
      return null;
    }, 'the visitor chat in the inbox', 30_000);
    const page = await inboxPage(h, conversation.id);
    const box = page.getByTestId('composer-body');
    await box.waitFor({ state: 'visible', timeout: 30_000 });
    const reply = fresh('Yes, in every size');
    await box.click();
    await page.keyboard.type(reply);
    await page.keyboard.press('Enter');
    const outbound = async () => (await entriesOf(h, expect, conversation.id)).filter((m) => m.direction === 'outbound' && m.body === reply);
    expect.ok(await within(15_000, async () => (await outbound()).length === 1), `Enter sends the chat reply (the page reads: ${await page.getByTestId('send-refused').innerText().catch(() => 'no refusal')})`);
  },

  async 'on email Enter starts a new line and Ctrl+Enter sends'({ h, expect }) {
    await sender(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const sent = await done(expect, rest(h, ADMIN), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: fresh('Your quote'), body: 'Here is your quote.' }, 'the Admin emails Ada');
    const id = sent.conversationId;
    await settle(h);
    const page = await inboxPage(h, id);
    const box = page.getByTestId('composer-body');
    await box.waitFor({ state: 'visible', timeout: 30_000 });
    const first = fresh('Thanks for asking');
    await box.click();
    await page.keyboard.type(first);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Kind regards, Sam');
    const lines = (await box.innerText()).split(/\n+/).map((l) => l.trim()).filter(Boolean);
    expect.equal(lines, [first, 'Kind regards, Sam'], 'Enter starts a new line in an email reply');
    await page.waitForTimeout(1_500);
    const outbound = async () => (await entriesOf(h, expect, id)).filter((m) => m.direction === 'outbound' && (m.body ?? '').includes(first));
    expect.equal((await outbound()).length, 0, 'nothing is sent on Enter');
    await page.keyboard.press('Control+Enter');
    expect.ok(await within(15_000, async () => (await outbound()).length === 1), `Ctrl+Enter sends it (the page reads: ${await page.getByTestId('send-refused').innerText().catch(() => 'no refusal')})`);
  },
};

export default checks;
