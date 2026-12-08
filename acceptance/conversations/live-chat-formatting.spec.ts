// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import * as AI from '../contracts/ai.ts';
import * as CH from '../contracts/channels.ts';
import { frontDesk, script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { READ_TOOLS, TEXTED_TOOLS, USER, V, asWritten, fresh, smsTo, texted, without, type Message } from '../_support/messaging.ts';
import { memo } from '../_support/platform.ts';
import { S, addressOf, publish, siteWith, visitor, type Live, type Project } from '../_support/sites.ts';
import { ADMIN, ada, call, done, forbidden, poll, rest, withRole } from '../_support/steps.ts';

const VISITOR = ['live-chat.visitor.open', 'live-chat.visitor.write', 'live-chat.visitor.read'];
const SITE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.update', 'sites.projects.publish', 'sites.chat-widgets.create', 'sites.chat-widgets.update'];
const AGENT = ['live-ai-agents.create', 'live-ai-agents.publish', 'wallet.topups.create'];
const READ = [...READ_TOOLS, 'conversations.get'];

export const uses: BindingFile['uses'] = {
  'conversations.live-chat.formatting.ac1': [...READ, ...VISITOR, ...SITE, ...AGENT],
  'conversations.live-chat.formatting.ac2': [...READ, ...VISITOR, ...SITE, ...AGENT],
  'conversations.live-chat.formatting.ac3': [...READ, ...VISITOR, ...SITE],
  'conversations.live-chat.formatting.ac4': [...READ, ...TEXTED_TOOLS],
  'conversations.live-chat.formatting.ac5': [...READ, ...VISITOR, ...SITE],
  'conversations.live-chat.formatting.ac6': [...READ, ...VISITOR, ...SITE],
};

interface Placed {
  key: string;
  channelAccountId: string;
  home: Project & { live: Live };
}

async function placed(h: Harness, expect: Expect, name: string, agent?: string): Promise<Placed> {
  const home = await siteWith(h, expect, 'Acme home', ['/']);
  const made = await done(expect, rest(h, ADMIN), S.WidgetCreate, { name: `${name} ${Date.now().toString(36)}`, allowedHosts: [], preChat: [], projectIds: [home.id] }, `creating the widget '${name}' on 'Acme home'`);
  if (agent !== undefined) {
    await done(expect, rest(h, ADMIN), S.WidgetUpdate, { id: made.id, agentId: agent, agentMode: 'always' }, `the Live AI agent answering '${name}'`);
    await done(expect, rest(h, ADMIN), AI.AgentPublish, { id: agent }, 'publishing the agent');
  }
  return { key: made.widgetKey, channelAccountId: made.channelAccountId, home: await publish(h, expect, home) };
}

const support = (h: Harness, expect: Expect): Promise<Placed> =>
  memo(h, 'live-chat formatting: Support', async () => {
    await funded(h, expect);
    const agent = await frontDesk(h, expect, 'Site helper');
    return placed(h, expect, 'Support', agent.id);
  });

const teamChat = (h: Harness, expect: Expect): Promise<Placed> => memo(h, 'live-chat formatting: Team chat', () => placed(h, expect, 'Team chat'));

const tagOf = (word: string): string => `${word}${Date.now().toString(36)}`;

function drain(h: Harness): void {
  if (h.fakes.ai.pending() > 0) h.fakes.ai.reset();
}

function conversationWith(h: Harness, expect: Expect, w: Placed, tag: string, what: string) {
  return poll(async () => {
    const list = await done(expect, rest(h, USER), V.ConversationList, { filter: { channelAccountId: w.channelAccountId }, limit: 100 }, 'the inbox');
    return list.conversations.find((c) => c.lastMessage?.body.includes(tag) === true) ?? null;
  }, what, 60_000);
}

function entryWhere(h: Harness, expect: Expect, conversationId: string, match: (m: Message) => boolean, what: string): Promise<Message> {
  return poll(async () => {
    const list = await done(expect, rest(h, USER), V.MessageList, { conversationId, limit: 200 }, 'the conversation');
    return list.messages.find(match) ?? null;
  }, what, 60_000);
}

type Locator = ReturnType<BrowserPage['locator']>;

interface Drawn {
  text: string;
  bold: { text: string; weight: number }[];
  items: { text: string; parent: string; display: string }[];
  italics: string[];
  chatText: number;
  images: number;
  handlers: number;
  links: string[];
}

type El = {
  innerText?: string;
  textContent: string | null;
  tagName: string;
  parentElement: El | null;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<El>;
};

function drawnOf(bubble: Locator): Promise<Drawn> {
  return bubble.evaluate(
    (node) => {
      const el = node as unknown as El;
      const win = globalThis as unknown as { getComputedStyle(e: El): { fontWeight: string; display: string } };
      const style = (e: El) => win.getComputedStyle(e);
      const all = (selector: string) => Array.from(el.querySelectorAll(selector));
      return {
        text: el.innerText ?? el.textContent ?? '',
        bold: all('strong, b').map((s) => ({ text: s.textContent ?? '', weight: Number(style(s).fontWeight) })),
        items: all('li').map((li) => ({ text: li.textContent ?? '', parent: li.parentElement?.tagName ?? '', display: style(li).display })),
        italics: all('em, i').map((e) => e.textContent ?? ''),
        chatText: all('[data-testid="chat-text"]').length,
        images: all('img').length,
        handlers: all('[onerror]').length,
        links: all('a').map((a) => a.getAttribute('href') ?? ''),
      } satisfies Drawn;
    },
    undefined,
    { timeout: 5_000 },
  );
}

function formatted(expect: Expect, drawn: Drawn, heading: string, items: readonly string[], where: string): void {
  const shown = JSON.stringify(drawn).slice(0, 700);
  expect.ok(drawn.bold.some((b) => b.text === heading && b.weight >= 600), `${where}: '${heading}' shows in bold: ${shown}`);
  expect.equal(drawn.items.map((i) => i.text.trim()), [...items], `${where}: the items show as list items: ${shown}`);
  expect.ok(drawn.items.every((i) => i.parent === 'UL' && i.display === 'list-item'), `${where}: in a bulleted list: ${shown}`);
  expect.ok(!drawn.text.includes('*'), `${where}: no asterisk is left in the words: ${JSON.stringify(drawn.text)}`);
  expect.ok(!drawn.text.includes('-'), `${where}: no dash is left in the words: ${JSON.stringify(drawn.text)}`);
}

async function inbox(h: Harness, conversationId: string, who = USER): Promise<{ page: BrowserPage; dialogs: string[] }> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss().catch(() => undefined);
  });
  await page.goto(browser.path('Acme', `conversations/${conversationId}`));
  return { page, dialogs };
}

async function bubbleIn(page: BrowserPage, words: string, direction: 'inbound' | 'outbound', what: string): Promise<Locator> {
  const entry = page.locator(`[data-testid="message"][data-direction="${direction}"]`).filter({ hasText: words }).last();
  const shown = await entry.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
  if (!shown) throw new Error(`${what}: no message holding '${words}' showed in the conversation at ${page.url()}; it read ${JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-600))}`);
  return entry.locator('> div').first();
}

const OPEN_SHADOWS = "(() => { const attach = Element.prototype.attachShadow; Element.prototype.attachShadow = function (init) { return attach.call(this, { ...init, mode: 'open' }); }; })();";

let visitors = 0;

async function visiting(h: Harness, w: Placed): Promise<{ page: BrowserPage; chat: Locator; dialogs: string[] }> {
  const page = await (await h.browser()).page({});
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss().catch(() => undefined);
  });
  visitors += 1;
  const address = `198.51.100.${(visitors % 150) + 60}`;
  const context = page.context();
  await context.addInitScript({ content: OPEN_SHADOWS });
  await context.route(/^https:\/\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    try {
      const body = request.postData();
      const headers = { ...(await request.allHeaders()), host: url.host, 'x-forwarded-for': address };
      const answer = await h.fetch(url.href, { method: request.method(), headers, ...(body === null ? {} : { body }) });
      await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
    } catch (error) {
      if (/Request context disposed|has been closed|Target closed|Fetch response has been disposed/i.test(String(error))) return;
      throw error;
    }
  });
  const design = page.waitForResponse((r) => r.url().includes(`/_ps/api?key=${encodeURIComponent(w.key)}`), { timeout: 60_000 });
  await page.goto(addressOf(w.home));
  await design;
  const chat = page.locator(`[data-ps-chat="${w.key}"]`).first();
  await chat.locator('.launcher').click({ timeout: 30_000 });
  await chat.locator('textarea').waitFor({ state: 'visible', timeout: 20_000 });
  return { page, chat, dialogs };
}

async function writeIn(chat: Locator, body: string): Promise<void> {
  await chat.locator('textarea').fill(body);
  await chat.locator('button.send').click();
  const shown = await chat.locator('.msg.me').filter({ hasText: body }).first().waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
  if (!shown) throw new Error(`the widget never showed what the visitor wrote, '${body}'`);
}

async function bubbleInWidget(chat: Locator, tag: string, what: string): Promise<Locator> {
  const bubble = chat.locator('.msg.them').filter({ hasText: tag }).last();
  const shown = await bubble.waitFor({ state: 'visible', timeout: 45_000 }).then(() => true, () => false);
  if (!shown) throw new Error(`${what}: no reply holding '${tag}' showed in the widget; it read ${JSON.stringify(((await chat.locator('.log').textContent().catch(() => '')) ?? '').slice(-600))}`);
  return bubble;
}

function widgetRisks(chat: Locator): Promise<{ handlers: number; scriptLinks: number }> {
  return chat.evaluate((node) => {
    const root = (node as unknown as { shadowRoot: { querySelectorAll(selector: string): ArrayLike<unknown> } | null }).shadowRoot;
    if (root === null) return { handlers: -1, scriptLinks: -1 };
    return { handlers: root.querySelectorAll('[onerror]').length, scriptLinks: root.querySelectorAll('a[href^="javascript:"]').length };
  });
}

async function closing(...pages: (BrowserPage | undefined)[]): Promise<void> {
  for (const page of pages) await page?.context().close().catch(() => undefined);
}

async function visitorWrites(h: Harness, expect: Expect, w: Placed, body: string): Promise<void> {
  const d = visitor(h);
  const opened = await done(expect, d, CH.VisitorOpen, { widgetKey: w.key, pageUrl: addressOf(w.home) }, "opening the widget on 'Acme home'");
  await done(expect, d, CH.VisitorWrite, { widgetKey: w.key, visitorToken: opened.visitorToken, body }, `the visitor writing '${body}'`);
}

const HOURS = ['Monday to Friday from 9 to 6', 'Saturday from 10 to 4'] as const;
const hoursReply = (heading: string): string => `**${heading}**\n${HOURS.map((item) => `- ${item}`).join('\n')}`;
const DAYS = ['Tuesday mornings', 'Friday afternoons'] as const;
const IMG = '<img src=x onerror=alert(1)>';

export default {
  'conversations.live-chat.formatting.ac1': async ({ h, expect }) => {
    const w = await support(h, expect);
    const tag = tagOf('hours');
    const heading = `Opening hours ${tag}`;
    let page: BrowserPage | undefined;
    try {
      script(h, [{ text: hoursReply(heading) }]);
      await visitorWrites(h, expect, w, 'When are you open?');
      const conversation = await conversationWith(h, expect, w, tag, "the agent's reply in the inbox");
      const reply = await entryWhere(h, expect, conversation.id, (m) => m.direction === 'outbound' && m.body.includes(tag), "the agent's reply");
      expect.equal(reply.author?.kind, 'live-ai-agent', 'the reply is the Live AI agent\'s');
      const opened = await inbox(h, conversation.id);
      page = opened.page;
      formatted(expect, await drawnOf(await bubbleIn(page, tag, 'outbound', "the agent's reply")), heading, HOURS, 'the inbox');
    } finally {
      drain(h);
      await closing(page);
    }
  },

  'conversations.live-chat.formatting.ac2': async ({ h, expect }) => {
    const w = await support(h, expect);
    const tag = tagOf('hours');
    const heading = `Opening hours ${tag}`;
    let page: BrowserPage | undefined;
    try {
      const visit = await visiting(h, w);
      page = visit.page;
      script(h, [{ text: hoursReply(heading) }]);
      await writeIn(visit.chat, 'What are your opening hours?');
      formatted(expect, await drawnOf(await bubbleInWidget(visit.chat, tag, "the agent's reply")), heading, HOURS, 'the widget');
    } finally {
      drain(h);
      await closing(page);
    }
  },

  'conversations.live-chat.formatting.ac3': async ({ h, expect }) => {
    const w = await teamChat(h, expect);
    const tag = tagOf('days');
    const heading = `Delivery days ${tag}`;
    const pages: BrowserPage[] = [];
    try {
      const visit = await visiting(h, w);
      pages.push(visit.page);
      await writeIn(visit.chat, `Which days do you deliver ${tag}?`);
      const conversation = await conversationWith(h, expect, w, tag, "the visitor's chat in the inbox");
      const { page } = await inbox(h, conversation.id);
      pages.push(page);
      await bubbleIn(page, tag, 'inbound', "the visitor's message");
      await page.getByTestId('composer-body').fill(`**${heading}**\n${DAYS.map((d) => `- ${d}`).join('\n')}`);
      await page.getByTestId('composer-send').click({ timeout: 10_000 });
      await entryWhere(h, expect, conversation.id, (m) => m.direction === 'outbound' && m.body.includes(heading), 'the reply in the conversation');
      formatted(expect, await drawnOf(await bubbleIn(page, heading, 'outbound', 'the reply')), heading, DAYS, 'the inbox');
      formatted(expect, await drawnOf(await bubbleInWidget(visit.chat, heading, 'the reply')), heading, DAYS, 'the widget');
    } finally {
      await closing(...pages);
    }
  },

  'conversations.live-chat.formatting.ac4': async ({ h, expect }) => {
    const words = 'Your *booking* is confirmed';
    const a = await ada(h, expect);
    let page: BrowserPage | undefined;
    try {
      const { conversation } = await texted(h, expect, a, fresh('Is my booking confirmed'));
      const opened = await inbox(h, conversation.id);
      page = opened.page;
      await page.getByTestId('composer-body').fill(words);
      const mark = h.fakes.sms.sent.length;
      await page.getByTestId('composer-send').click({ timeout: 10_000 });
      const sent = await entryWhere(h, expect, conversation.id, (m) => m.direction === 'outbound' && m.body.includes(words), 'the SMS reply in the conversation');
      expect.equal(sent.channel, 'sms', 'the reply goes by SMS');
      const got = await poll(async () => smsTo(h, mark, a.phone ?? '').find((m) => m.body.includes('confirmed')) ?? null, 'the SMS at the fake provider', 30_000);
      expect.ok([got.body, asWritten(got.body, { first: true })].includes(words), `the fake SMS provider receives the same words: ${JSON.stringify(got.body)}`);
      const drawn = await drawnOf(await bubbleIn(page, 'is confirmed', 'outbound', 'the SMS reply'));
      expect.ok(drawn.text.includes(words), `the inbox shows the words exactly as sent, asterisks included: ${JSON.stringify(drawn.text)}`);
      expect.equal([drawn.italics, drawn.bold.map((b) => b.text), drawn.items.length, drawn.chatText], [[], [], 0, 0], `nothing in it is formatted: ${JSON.stringify(drawn).slice(0, 500)}`);
    } finally {
      await closing(page);
    }
  },

  'conversations.live-chat.formatting.ac5': async ({ h, expect }) => {
    const w = await teamChat(h, expect);
    const tag = tagOf('look');
    const body = `Have a look ${tag} ${IMG} and [open this](javascript:alert(1)) now`;
    const pages: BrowserPage[] = [];
    try {
      const visit = await visiting(h, w);
      pages.push(visit.page);
      await writeIn(visit.chat, `Can you show me ${tag}?`);
      const conversation = await conversationWith(h, expect, w, tag, "the visitor's chat in the inbox");
      await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body }, 'the User replies');
      const inWidget = await bubbleInWidget(visit.chat, `Have a look ${tag}`, 'the reply');
      await visit.page.waitForTimeout(1_000);
      const widgetShows = await drawnOf(inWidget);
      expect.ok(widgetShows.text.includes(IMG), `the widget shows the picture tag as words: ${JSON.stringify(widgetShows.text)}`);
      expect.ok(widgetShows.text.includes('open this'), `the link's words show: ${JSON.stringify(widgetShows.text)}`);
      expect.equal([widgetShows.images, widgetShows.handlers], [0, 0], 'the widget draws no picture and no element with an error handler for it');
      expect.ok(widgetShows.links.every((href) => !/^\s*javascript:/i.test(href)), `nothing in the widget links to the script address: ${JSON.stringify(widgetShows.links)}`);
      expect.equal(await widgetRisks(visit.chat), { handlers: 0, scriptLinks: 0 }, 'no element of the widget carries an error handler or a script link');
      expect.equal(visit.dialogs, [], 'no dialog opens in the visitor\'s page');
      const { page, dialogs } = await inbox(h, conversation.id);
      pages.push(page);
      const inInbox = await bubbleIn(page, `Have a look ${tag}`, 'outbound', 'the reply');
      await page.waitForTimeout(1_000);
      const inboxShows = await drawnOf(inInbox);
      expect.ok(inboxShows.text.includes(IMG), `the inbox shows the picture tag as words: ${JSON.stringify(inboxShows.text)}`);
      expect.ok(inboxShows.text.includes('open this'), `the link's words show: ${JSON.stringify(inboxShows.text)}`);
      expect.equal([inboxShows.images, inboxShows.handlers], [0, 0], 'the inbox draws no picture and no element with an error handler for it');
      expect.ok(inboxShows.links.every((href) => !/^\s*javascript:/i.test(href)), `nothing in the inbox links to the script address: ${JSON.stringify(inboxShows.links)}`);
      expect.equal([await page.locator('[onerror]').count(), await page.locator('a[href^="javascript:"]').count()], [0, 0], 'no element of the page carries an error handler or a script link');
      expect.equal(dialogs, [], 'no dialog opens in the inbox');
    } finally {
      await closing(...pages);
    }
  },

  'conversations.live-chat.formatting.ac6': async ({ h, expect }) => {
    const w = await teamChat(h, expect);
    const tag = tagOf('private');
    await visitorWrites(h, expect, w, `Is my order ready ${tag}?`);
    const conversation = await conversationWith(h, expect, w, tag, "the visitor's chat in the inbox");
    const reply = `**Order ready ${tag}**\n- Collect it at the front desk`;
    await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body: reply }, 'the team replies');
    await entryWhere(h, expect, conversation.id, (m) => m.direction === 'outbound' && m.body.includes(tag), 'the reply in the conversation');
    let page: BrowserPage | undefined;
    try {
      await withRole(h, USER, without('conversations', ['view']), async () => {
        const got = await call(rest(h, USER), V.ConversationGet, { id: conversation.id, markRead: false });
        forbidden(expect, got, 'opening the chat without view in Conversations');
        forbidden(expect, await call(rest(h, USER), V.MessageList, { conversationId: conversation.id }), 'reading its messages without view in Conversations');
        const reason = got.ok ? '(no error)' : got.error.message;
        const opened = await inbox(h, conversation.id);
        page = opened.page;
        const refusal = page.locator('[data-testid="conversation-not-found"], [data-testid="read-no-access"]').first();
        const refused = await refusal.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false);
        const screen = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
        expect.ok(refused, `the conversation is refused on the web: the page read ${JSON.stringify(screen.slice(-600))}`);
        const says = (await refusal.innerText().catch(() => '')).replace(/\s+/g, ' ');
        expect.ok(says.includes(reason), `with the permission error ('${reason}'): the page says ${JSON.stringify(says)}`);
        expect.equal(await page.locator('[data-testid="message"]').count(), 0, 'none of the chat shows');
        expect.ok(!screen.includes(tag), `neither the visitor's words nor the reply show: ${JSON.stringify(screen.slice(-600))}`);
      });
    } finally {
      await closing(page);
    }
  },
} satisfies Bindings;
