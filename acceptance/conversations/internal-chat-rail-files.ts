// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { poll, rest, userId } from '../_support/steps.ts';

const WAIT = 20_000;
const SAM = 'Sam';
const KIM = 'Kim';
const THIRD = 'Acme User';
const NAME = 'Whitcombe fitting';
const NOTES = { name: 'fitting-notes.txt', text: 'Bring the long tape and the blue swatches for the Whitcombe fitting.' };
const PLAN = { name: 'floor-plan.txt', text: 'Fitting room two, by the window.' };
type Locator = ReturnType<BrowserPage['locator']>;

interface Chat {
  id: string;
  memberIds: string[];
  name: string | null;
  unreadCount: number;
  lastMessage: { body: string } | null;
}
interface ChatMessage {
  body: string;
  authorId: string;
  files: { id: string; name: string; sizeBytes: number }[];
}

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
const gone = (l: Locator, ms = WAIT): Promise<boolean> => l.waitFor({ state: 'detached', timeout: ms }).then(() => true, () => false);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function pageText(page: BrowserPage): Promise<string> {
  return JSON.stringify((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900));
}

async function chatsOf(h: Harness, expect: Expect, who: string): Promise<{ chats: Chat[]; unreadTotal: number }> {
  return expect.done<{ chats: Chat[]; unreadTotal: number }>(await rest(h, who).call('conversations.team-chats.list', {}), `listing ${who}'s chats`);
}

async function messagesOf(h: Harness, expect: Expect, who: string, chatId: string): Promise<ChatMessage[]> {
  return expect.done<{ messages: ChatMessage[] }>(await rest(h, who).call('conversations.team-chats.messages.list', { chatId }), `reading the chat as ${who}`).messages;
}

async function theChat(h: Harness, expect: Expect, who = KIM): Promise<Chat> {
  const chat = (await chatsOf(h, expect, who)).chats.find((c) => c.memberIds.includes(userId(h, KIM)) && c.memberIds.includes(userId(h, SAM)));
  if (!chat) throw new Error("Kim's chat with Sam from the second check is missing");
  return chat;
}

async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await sleep(500);
  }
}

async function settingsOf(page: BrowserPage, expect: Expect): Promise<Locator> {
  await page.getByTestId('chat-settings-open').click();
  const dialog = page.getByTestId('chat-settings');
  expect.ok(await visible(dialog, 10_000), `Chat settings opens: ${await pageText(page)}`);
  return dialog;
}

async function attach(h: Harness, page: BrowserPage, file: { name: string; text: string }): Promise<string> {
  const seen: string[] = [];
  const onResponse = (r: { url(): string; status(): number; text(): Promise<string> }) => {
    if (r.url().includes('upload')) void r.text().then((t) => seen.push(`${String(r.status())} ${r.url().replace(/^https?:\/\/[^/]+/, '')} ${t.slice(0, 300)}`), () => undefined);
  };
  page.on('response', onResponse);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10_000 }), page.getByTestId('chat-attach').click()]);
  await chooser.setFiles({ name: file.name, mimeType: 'text/plain', buffer: Buffer.from(file.text, 'utf8') });
  await sleep(3_000);
  page.off('response', onResponse);
  const toasts = await page.getByTestId('toast').allInnerTexts().catch(() => []);
  const server = h.unexpectedErrors.filter((e) => e.tool.includes('team-chats')).map((e) => `${e.tool}: ${e.error instanceof Error ? (e.error.stack ?? e.error.message).slice(0, 600) : String(e.error)}`);
  return JSON.stringify({ upload: seen, toasts, server });
}

const membersLine = (page: BrowserPage): Locator => page.getByTestId('chat-thread').getByText(/^\d+ members?$/).first();

async function railSwitches(h: Harness, expect: Expect): Promise<void> {
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, 'conversations');
    const rail = page.getByTestId('inbox-rail');
    expect.ok(await visible(rail), `the inbox shows the rail: ${await pageText(page)}`);
    expect.equal(await rail.getByTestId('rail-inbox').getAttribute('aria-current'), 'page', 'Team inbox is the current one on the inbox');
    expect.equal(await rail.getByTestId('rail-internal-chat').getAttribute('aria-current'), null, 'Internal chat is not');
    await rail.getByTestId('rail-internal-chat').click();
    await page.waitForURL(/\/conversations\/internal-chat/, { timeout: WAIT });
    expect.ok(await visible(page.getByTestId('internal-chat')), `the rail's Internal chat opens Internal chat: ${await pageText(page)}`);
    const chatRail = page.getByTestId('inbox-rail');
    expect.ok(await visible(chatRail), 'Internal chat shows the rail too');
    expect.equal(await chatRail.getByTestId('rail-internal-chat').getAttribute('aria-current'), 'page', 'with Internal chat the current one');
    await chatRail.getByTestId('rail-inbox').click();
    await page.waitForURL((url) => /\/conversations\/?$/.test(url.pathname), { timeout: WAIT });
    expect.ok(await gone(page.getByTestId('internal-chat'), 10_000), `the rail's Team inbox goes back to the inbox: ${await pageText(page)}`);
    expect.equal(await page.getByTestId('rail-inbox').getAttribute('aria-current'), 'page', 'Team inbox is current again');
  } finally {
    await closing(page);
  }
}

async function railCurrentOnce(h: Harness, expect: Expect): Promise<void> {
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, 'conversations/internal-chat');
    const rail = page.getByTestId('inbox-rail');
    expect.ok(await visible(rail), `Internal chat shows the rail: ${await pageText(page)}`);
    const marked = rail.locator('[aria-current="page"]');
    const current: (string | null)[] = [];
    for (let i = 0; i < (await marked.count()); i++) current.push(await marked.nth(i).getAttribute('data-testid'));
    const looks = await rail.getByTestId('rail-inbox').getAttribute('class');
    expect.equal(current, ['rail-internal-chat'], `only Internal chat is marked the current page (Team inbox's classes: '${String(looks)}')`);
  } finally {
    await closing(page);
  }
}

async function railBadge(h: Harness, expect: Expect): Promise<void> {
  const words = 'Are you free for the Whitcombe fitting on Friday at three?';
  const kim = rest(h, KIM);
  const chat = expect.done<{ id: string }>(await kim.call('conversations.team-chats.start', { userIds: [userId(h, SAM)] }), 'Kim starts a chat with Sam');
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, 'conversations');
    const rail = page.getByTestId('inbox-rail');
    expect.ok(await visible(rail), `the inbox shows the rail: ${await pageText(page)}`);
    await sleep(1_500);
    expect.equal(await rail.getByTestId('rail-internal-chat-unread').count(), 0, 'no badge while nothing is unread');
    expect.done(await kim.call('conversations.team-chats.send', { chatId: chat.id, body: words }), 'Kim writes to Sam');
    expect.equal((await chatsOf(h, expect, SAM)).unreadTotal, 1, 'Sam has one unread chat message');
    const badge = rail.getByTestId('rail-internal-chat-unread');
    expect.ok(await visible(badge, 25_000), `Sam's rail shows a badge on the inbox within the 15 s refresh: ${await pageText(page)}`);
    expect.equal((await badge.innerText()).trim(), '1', 'counting one');
    expect.equal(await page.getByTestId('internal-chat').count(), 0, 'Sam is still on the inbox');
    const label = await rail.getByTestId('rail-internal-chat').getAttribute('aria-label');
    expect.ok((label ?? '').includes('1'), `the button's name carries the count: '${String(label)}'`);

    await page.getByTestId('inbox-views').click();
    const menuBadge = page.getByTestId('messaging-page-internal-chat-unread');
    expect.ok(await visible(menuBadge, 10_000), `the views menu's Internal chat item shows the count too: ${await pageText(page)}`);
    expect.equal((await menuBadge.innerText()).trim(), '1', 'counting one');
    await page.keyboard.press('Escape');

    await rail.getByTestId('rail-internal-chat').click();
    await page.waitForURL(/\/conversations\/internal-chat/, { timeout: WAIT });
    const row = page.getByTestId('chat-row').filter({ hasText: words });
    expect.ok(await visible(row), `Internal chat lists Kim's chat with her message: ${await pageText(page)}`);
    await row.click();
    expect.ok(await visible(page.getByTestId('chat-thread').getByTestId('chat-message').filter({ hasText: words })), `Sam reads it: ${await pageText(page)}`);
    expect.ok(await gone(page.getByTestId('rail-internal-chat-unread'), 25_000), `the rail's badge clears once Sam has read it: ${await pageText(page)}`);
    expect.equal((await chatsOf(h, expect, SAM)).unreadTotal, 0, 'Sam has nothing unread left');
    await page.getByTestId('rail-inbox').click();
    await page.waitForURL((url) => /\/conversations\/?$/.test(url.pathname), { timeout: WAIT });
    await sleep(1_500);
    expect.equal(await page.getByTestId('rail-internal-chat-unread').count(), 0, 'and no badge back on the inbox');
  } finally {
    await closing(page);
  }
}

async function rename(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(page.getByTestId('chat-thread')), `the chat opens: ${await pageText(page)}`);
    expect.equal((await membersLine(page).innerText()).trim(), '2 members', 'the header counts two members');
    const dialog = await settingsOf(page, expect);
    expect.equal(await dialog.getByTestId('chat-rename').isDisabled(), true, 'Rename is off while the name is unchanged');
    await dialog.getByTestId('chat-rename-input').fill(NAME);
    await dialog.getByTestId('chat-rename').click();
    const named = await until(async () => (await theChat(h, expect)).name === NAME, 10_000);
    expect.ok(named, 'Rename stores the name');
    await page.keyboard.press('Escape');
    expect.ok(await visible(page.getByTestId('chat-title').filter({ hasText: NAME }), 15_000), `the header reads the new name: ${await pageText(page)}`);
    expect.ok(await visible(page.getByTestId('chat-row').filter({ hasText: NAME }), 15_000), `and so does the list: ${await pageText(page)}`);
  } finally {
    await closing(page);
  }
}

async function addTeammate(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  let sam: BrowserPage | undefined;
  let third: BrowserPage | undefined;
  try {
    sam = await opened(h, SAM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(sam.getByTestId('chat-thread')), `the chat opens: ${await pageText(sam)}`);
    const dialog = await settingsOf(sam, expect);
    await dialog.locator('[aria-label^="Add a teammate"]').first().click();
    await sam.getByRole('combobox').last().fill(THIRD);
    await sam.getByRole('option').filter({ hasText: THIRD }).first().click({ timeout: 10_000 });
    const added = await until(async () => (await theChat(h, expect)).memberIds.includes(userId(h, THIRD)), 10_000);
    expect.ok(added, `picking the Acme User adds them to the chat: ${await pageText(sam)}`);
    expect.ok(await visible(dialog.getByTestId('chat-member').filter({ hasText: THIRD }), 10_000), `the dialog lists the Acme User among the members: ${await pageText(sam)}`);
    await sam.keyboard.press('Escape');
    expect.ok(await visible(sam.getByTestId('chat-thread').getByText('3 members'), 15_000), `the header counts three members: ${await pageText(sam)}`);
    expect.ok((await chatsOf(h, expect, THIRD)).chats.some((c) => c.id === chat.id), 'the Acme User lists the chat');
    third = await opened(h, THIRD, 'conversations/internal-chat');
    expect.ok(await visible(third.getByTestId('chat-row').filter({ hasText: NAME })), `the Acme User's Internal chat lists it by its name: ${await pageText(third)}`);
  } finally {
    await closing(sam, third);
  }
}

async function removeMember(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  let sam: BrowserPage | undefined;
  let kim: BrowserPage | undefined;
  try {
    sam = await opened(h, SAM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(sam.getByTestId('chat-thread')), `the chat opens: ${await pageText(sam)}`);
    const dialog = await settingsOf(sam, expect);
    const thirdRow = dialog.getByTestId('chat-member').filter({ hasText: THIRD });
    expect.ok(await visible(thirdRow, 10_000), 'the Acme User is listed among the members');
    await thirdRow.getByTestId('chat-member-remove').click();
    const toast = sam.getByTestId('toast');
    expect.ok(await visible(toast, 10_000), `the refusal shows in a toast: ${await pageText(sam)}`);
    const said = (await toast.innerText()).trim();
    expect.ok(said.includes('Only who started the chat'), `in the server's words: '${said}'`);
    expect.ok((await theChat(h, expect)).memberIds.includes(userId(h, THIRD)), 'the Acme User is still in the chat');
    expect.ok(await visible(dialog.getByTestId('chat-member').filter({ hasText: THIRD }), 5_000), 'and still listed');

    kim = await opened(h, KIM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(kim.getByTestId('chat-thread')), `Kim's chat opens: ${await pageText(kim)}`);
    const kimDialog = await settingsOf(kim, expect);
    await kimDialog.getByTestId('chat-member').filter({ hasText: THIRD }).getByTestId('chat-member-remove').click();
    const out = await until(async () => !(await theChat(h, expect)).memberIds.includes(userId(h, THIRD)), 10_000);
    expect.ok(out, `Kim, who started it, takes the Acme User out: ${await pageText(kim)}`);
    expect.ok(await gone(kimDialog.getByTestId('chat-member').filter({ hasText: THIRD }), 10_000), 'the dialog no longer lists the Acme User');
    await kim.keyboard.press('Escape');
    expect.ok(await visible(kim.getByTestId('chat-thread').getByText('2 members'), 15_000), `the header counts two members again: ${await pageText(kim)}`);
    expect.ok(!(await chatsOf(h, expect, THIRD)).chats.some((c) => c.id === chat.id), 'the Acme User no longer lists the chat');
  } finally {
    await closing(sam, kim);
  }
}

async function fileWithWords(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  const words = 'Notes for Friday attached.';
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(page.getByTestId('chat-thread')), `the chat opens: ${await pageText(page)}`);
    const said = await attach(h, page, NOTES);
    const pending = page.getByTestId('chat-pending-files');
    expect.ok(await visible(pending.filter({ hasText: NOTES.name }), 15_000), `the file waits under the box (${said}): ${await pageText(page)}`);
    await poll(async () => ((await page?.getByTestId('chat-send').isDisabled()) === false ? true : null), 'Send turns on once uploaded', 15_000);
    await page.getByTestId('chat-input').fill(words);
    await page.getByTestId('chat-send').click();
    const message = page.getByTestId('chat-message').filter({ hasText: words });
    expect.ok(await visible(message, 15_000), `the message shows: ${await pageText(page)}`);
    expect.ok(await visible(message.getByTestId('chat-file').filter({ hasText: NOTES.name }), 5_000), `with its file: ${await pageText(page)}`);
    expect.ok(await gone(pending, 10_000), 'the waiting file is cleared after sending');
    const last = (await messagesOf(h, expect, SAM, chat.id)).at(-1);
    expect.equal([last?.body, last?.authorId, last?.files.map((f) => [f.name, f.sizeBytes])], [words, userId(h, SAM), [[NOTES.name, Buffer.byteLength(NOTES.text)]]], 'stored as one message with the words and the file');
  } finally {
    await closing(page);
  }
}

async function fileAlone(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(page.getByTestId('chat-thread').getByTestId('chat-message').first()), `the chat opens with its messages: ${await pageText(page)}`);
    const before = await page.getByTestId('chat-message').count();
    expect.equal(await page.getByTestId('chat-send').isDisabled(), true, 'Send is off with nothing written and no file');
    const said = await attach(h, page, PLAN);
    expect.ok(await visible(page.getByTestId('chat-pending-files').filter({ hasText: PLAN.name }), 15_000), `the file waits under the box (${said}): ${await pageText(page)}`);
    await poll(async () => ((await page?.getByTestId('chat-send').isDisabled()) === false ? true : null), 'Send turns on with a file and no words', 15_000);
    await page.getByTestId('chat-send').click();
    const message = page.getByTestId('chat-message').filter({ has: page.getByTestId('chat-file').filter({ hasText: PLAN.name }) });
    expect.ok(await visible(message, 15_000), `the file-only message shows: ${await pageText(page)}`);
    expect.equal(await page.getByTestId('chat-message').count(), before + 1, 'one message more');
    const last = (await messagesOf(h, expect, SAM, chat.id)).at(-1);
    expect.equal([last?.body, last?.files.map((f) => f.name)], ['', [PLAN.name]], 'stored with no words and the file');
    expect.ok(await visible(page.getByTestId('chat-row').filter({ hasText: 'Sent a file' }), 15_000), `the list's last message reads Sent a file: ${await pageText(page)}`);
  } finally {
    await closing(page);
  }
}

async function recipientOpens(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, KIM, `conversations/internal-chat?chat=${chat.id}`);
    const file = page.getByTestId('chat-file').filter({ hasText: NOTES.name });
    expect.ok(await visible(file), `Kim sees Sam's file in the chat: ${await pageText(page)}`);
    expect.ok(await visible(page.getByTestId('chat-file').filter({ hasText: PLAN.name }), 5_000), 'and the file sent alone');
    const fileId = (await messagesOf(h, expect, KIM, chat.id)).flatMap((m) => m.files).find((f) => f.name === NOTES.name)?.id ?? '';
    const sample = expect.done<{ url: string }>(await rest(h, KIM).call('records.files.link', { fileId }), 'Kim may link the file');
    const fileOrigin = new URL(sample.url).origin;
    const asked: string[] = [];
    await page.context().route(`${fileOrigin}/**`, async (route) => {
      asked.push(route.request().url().replace(/[?#].*$/, ''));
      const answer = await h.api.fetch(new Request(route.request().url(), { method: route.request().method() }));
      await route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
    });
    const [tab] = await Promise.all([page.context().waitForEvent('page', { timeout: 15_000 }), file.click()]);
    const downloaded = tab.waitForEvent('download', { timeout: 15_000 }).then(async (d) => {
      const path = await d.path();
      const { readFile } = await import('node:fs/promises');
      return (await readFile(path, 'utf8')).toString();
    }, () => '');
    const shown = poll(async () => {
      const body = await tab.locator('body').innerText().catch(() => '');
      return body.includes(NOTES.text) ? body : null;
    }, 'the file shows in the tab', 15_000).catch(() => '');
    const text = await Promise.any([shown, downloaded].map((p) => p.then((t) => (t.includes(NOTES.text) ? t : Promise.reject(new Error('not yet')))))).catch(async () => `(url ${tab.url()}) ${await tab.locator('body').innerText().catch(() => '')}`);
    expect.ok(text.includes(NOTES.text), `the new tab opens the file with its content, shown or downloaded (file host asked for ${JSON.stringify(asked)}; toast: ${JSON.stringify(await page.getByTestId('toast').allInnerTexts())}): ${JSON.stringify(text.slice(0, 300))}`);
  } finally {
    await closing(page);
  }
}

async function leave(h: Harness, expect: Expect): Promise<void> {
  const chat = await theChat(h, expect);
  let page: BrowserPage | undefined;
  try {
    page = await opened(h, SAM, `conversations/internal-chat?chat=${chat.id}`);
    expect.ok(await visible(page.getByTestId('chat-thread')), `the chat opens: ${await pageText(page)}`);
    const dialog = await settingsOf(page, expect);
    await dialog.getByTestId('chat-leave').click();
    await page.waitForURL((url) => !url.searchParams.has('chat'), { timeout: WAIT });
    expect.ok(await gone(dialog, 10_000), 'the dialog closes');
    expect.ok(await visible(page.getByText('Pick a chat').first(), 10_000), `the page shows no chat open: ${await pageText(page)}`);
    expect.equal(await page.getByTestId('chat-thread').count(), 0, 'with no thread');
    expect.ok(await gone(page.getByTestId('chat-row').filter({ hasText: NAME }), 15_000), `the chat leaves Sam's list: ${await pageText(page)}`);
    expect.equal(await page.getByText('The chat could not be read').count(), 0, 'and no error shows');
    expect.ok(!(await chatsOf(h, expect, SAM)).chats.some((c) => c.id === chat.id), 'Sam no longer lists it');
    const kept = (await chatsOf(h, expect, KIM)).chats.find((c) => c.id === chat.id);
    expect.equal(kept?.memberIds, [userId(h, KIM)], 'Kim keeps it, without Sam');
  } finally {
    await closing(page);
  }
}

export const internalChatRailFiles = { railSwitches, railCurrentOnce, railBadge, rename, addTeammate, removeMember, fileWithWords, fileAlone, recipientOpens, leave };
