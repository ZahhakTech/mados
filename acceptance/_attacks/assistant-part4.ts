// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { script } from '../_support/ai-gateway.ts';
import { CAST_SENDER, funded, sender } from '../_support/email.ts';
import { OWNER, ada, getContact, rest } from '../_support/steps.ts';
import { appPage, shows, until, words } from '../sites/editor-browser.spec.ts';
import { USER, form } from '../sites/helpers.ts';

const WAIT = 30_000;
const PHONE = { width: 390, height: 844 };
const tag = () => Math.random().toString(36).slice(2, 10);

type Locator = ReturnType<BrowserPage['getByTestId']>;

async function acmePage(h: Harness, size: { width: number; height: number }) {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.setViewportSize(size);
  await page.addInitScript({
    content: `(() => {
      const md = navigator.mediaDevices ?? {};
      if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: md, configurable: true });
      md.getUserMedia = async () => ({ getTracks: () => [{ stop() {} }] });
    })();`,
  });
  return { page, path: (rest: string) => browser.path('Acme', rest) };
}

const panel = (page: BrowserPage) => page.getByTestId('assistant-panel');
const box = (page: BrowserPage) => page.getByTestId('assistant-input');
const closed = (page: BrowserPage) => until(async () => (await panel(page).count()) === 0, 5_000);

async function openPanel(page: BrowserPage, how: 'button' | 'keys'): Promise<boolean> {
  if (how === 'button') await page.getByTestId('assistant-toggle').click({ timeout: WAIT });
  else await page.keyboard.press('ControlOrMeta+j');
  return shows(box(page), WAIT);
}

async function toContacts(page: BrowserPage): Promise<void> {
  const link = page.locator('a[href$="/contacts"]:visible').first();
  const closedGroups = page.locator('[data-menu-group] button[aria-expanded="false"]');
  for (let tries = 0; tries < 12 && !(await link.isVisible().catch(() => false)); tries++) {
    if ((await closedGroups.count()) === 0) break;
    await closedGroups.first().click({ timeout: WAIT });
  }
  await link.click({ timeout: WAIT });
  await page.waitForURL(/\/contacts/, { timeout: WAIT });
}

function shotDir(): string {
  const logs = fileURLToPath(new URL('../../.check/logs/', import.meta.url));
  let newest = '';
  let at = 0;
  try {
    for (const name of readdirSync(logs)) {
      const s = statSync(join(logs, name));
      if (s.isDirectory() && s.mtimeMs > at) {
        at = s.mtimeMs;
        newest = name;
      }
    }
  } catch {
  }
  const dir = join(logs, newest, 'assistant-phone');
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function shoot(page: BrowserPage, name: string): Promise<void> {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shotDir(), `${name}.png`) });
}

async function onScreen(part: Locator, what: string): Promise<string | null> {
  if ((await part.count()) === 0) return `${what}: not there`;
  const b = await part.first().boundingBox();
  if (!b || b.width < 1 || b.height < 1) return `${what}: not shown`;
  const edge = 0.5;
  if (b.x < -edge || b.y < -edge || b.x + b.width > PHONE.width + edge || b.y + b.height > PHONE.height + edge) {
    return `${what}: off screen (${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)})`;
  }
  if (await part.first().isDisabled().catch(() => false)) return null;
  const top = await part.first().evaluate((node, [x, y]) => {
    interface Part {
      tagName: string;
      getAttribute(name: string): string | null;
      contains(other: Part): boolean;
    }
    const el = node as unknown as Part;
    const doc = (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): Part | null } }).document;
    const hit = doc.elementFromPoint(x as number, y as number);
    if (hit === null) return 'nothing';
    if (el === hit || el.contains(hit)) return 'it';
    const id = hit.getAttribute('data-testid');
    return `${hit.tagName.toLowerCase()}${id ? `[${id}]` : ''}`;
  }, [b.x + b.width / 2, b.y + b.height / 2]);
  return top === 'it' ? null : `${what}: covered by ${top}`;
}

async function noSideways(page: BrowserPage, what: string): Promise<string | null> {
  const wide = await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { scrollWidth: number } } }).document.documentElement.scrollWidth);
  return wide > PHONE.width + 1 ? `${what}: the page scrolls sideways (${wide} wide)` : null;
}

const problems = (all: (string | null)[]): string[] => all.filter((p): p is string => p !== null);

const checks: AttackChecks = {
  async "a send the answer made is folded with the reads, with no Undo, and the change beside it keeps its Undo"({ h, expect }) {
    await funded(h, expect);
    await sender(h, expect);
    const a = await ada(h, expect, { city: 'Lyon' });
    const subject = `Your visit ${tag()}`;
    const { page, path } = await acmePage(h, { width: 1440, height: 950 });
    try {
      await page.goto(path('contacts'));
      expect.ok(await openPanel(page, 'button'), 'the panel opens');
      const mode = page.getByTestId('assistant-mode');
      await mode.waitFor({ state: 'visible', timeout: WAIT });
      if ((await mode.getAttribute('aria-pressed')) !== 'true' && (await mode.isEnabled())) await mode.click();
      script(h, [
        { tool: 'contacts.update', input: { id: a.id, city: 'Paris' } },
        { tool: 'conversations.send', input: { contactId: a.id, channel: 'email', from: CAST_SENDER, subject, body: 'See you on Friday.' } },
        { tool: 'contacts.get', input: { id: a.id } },
        { text: `Ada now lives in Paris and has the email '${subject}'.` },
      ]);
      const response = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/assistant/messages/send'), { timeout: 60_000 });
      await box(page).fill('Move Ada to Paris and email her about Friday');
      await page.getByTestId('assistant-send').click();
      const body = (await (await response).json()) as { message?: { toolCalls?: { tool: string; ok: boolean; entryId: string | null }[] }; data?: { message?: { toolCalls?: { tool: string; ok: boolean; entryId: string | null }[] } } };
      const calls = body.message?.toolCalls ?? body.data?.message?.toolCalls ?? [];
      const sendCall = calls.find((c) => c.tool === 'conversations.send');
      expect.ok(sendCall?.ok === true && typeof sendCall.entryId === 'string', `the send went through and has its Activity log entry (${JSON.stringify(calls)})`);
      const answer = page.getByTestId('assistant-turn-assistant').last();
      expect.ok(await shows(answer.getByText('Ada now lives in Paris'), WAIT), `the answer shows (the panel shows: ${await words(panel(page), 600)})`);
      const changes = answer.getByTestId('assistant-change');
      expect.equal(await changes.count(), 1, `one change row, the city's (it shows: ${(await answer.innerText()).replace(/\s+/g, ' ')})`);
      expect.equal(await answer.getByTestId('assistant-change-undo').count(), 1, 'with the one Undo');
      const toggle = answer.getByTestId('assistant-steps-toggle');
      expect.ok(await shows(toggle, 5_000), 'the send and the read are folded under one line');
      expect.ok(/\(2\)/.test(await toggle.innerText()), `that counts the two (${await toggle.innerText()})`);
      await toggle.click();
      const folded = answer.locator('details li');
      expect.equal(await folded.count(), 2, 'two steps are under it');
      const under = (await folded.allInnerTexts()).join(' | ');
      expect.ok(/send|email|message/i.test(under), `one of them is the send (${under})`);
      await changes.first().getByTestId('assistant-change-undo').click();
      expect.ok(await shows(changes.first().getByText('Undone', { exact: true }), 15_000), "the city's Undo works");
      expect.equal((await getContact(expect, rest(h, OWNER), a.id)).city, 'Lyon', 'Ada is back in Lyon');
    } finally {
      await page.context().close();
    }
  },

  async 'words typed and not sent survive Esc and the close button, reopened by the button or Ctrl/Cmd+J, until sent'({ h, expect }) {
    await funded(h, expect);
    const { page, path } = await acmePage(h, { width: 1440, height: 950 });
    try {
      await page.goto(path('home'));
      const typed = `Find every Contact in Lyon\nand tag them ${tag()}`;
      expect.ok(await openPanel(page, 'button'), 'the panel opens');
      await box(page).fill(typed);
      await box(page).press('Escape');
      expect.ok(await closed(page), 'Esc closes the panel');
      expect.ok(await openPanel(page, 'button'), 'the Assistant button opens it again');
      expect.equal(await box(page).inputValue(), typed, 'the words typed are still in the box after Esc');
      await page.getByTestId('assistant-close').click();
      expect.ok(await closed(page), 'the close button closes the panel');
      expect.ok(await openPanel(page, 'keys'), 'Ctrl/Cmd+J opens it again');
      expect.equal(await box(page).inputValue(), typed, 'the words typed are still in the box after the close button');
      await page.keyboard.press('ControlOrMeta+j');
      expect.ok(await closed(page), 'Ctrl/Cmd+J closes it');
      expect.ok(await openPanel(page, 'keys'), 'and opens it again');
      expect.equal(await box(page).inputValue(), typed, 'the words are still there after Ctrl/Cmd+J closed it');

      const t = tag();
      script(h, [{ text: `Tagged them (${t}).` }]);
      await page.getByTestId('assistant-send').click();
      expect.ok(await shows(page.getByTestId('assistant-messages').getByText(`Tagged them (${t}).`), 60_000), 'the answer shows');
      expect.equal(await box(page).inputValue(), '', 'the box is empty once sent');
      await page.getByTestId('assistant-close').click();
      expect.ok(await closed(page), 'closed again');
      expect.ok(await openPanel(page, 'button'), 'opened again');
      expect.equal(await box(page).inputValue(), '', 'the words sent do not come back');
    } finally {
      await page.context().close();
    }
  },

  async "an Ask AI opening with no words of its own keeps the words typed, its chip added"({ h, expect }) {
    const f = await form(h, expect, 'Harbour Pilates trial class', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const { page, at } = await appPage(h, USER);
    try {
      await page.goto(`${at(`sites/${f.projectId}`)}?view=fields`);
      expect.ok(await shows(page.locator(`[data-testid="form-builder"][data-form-id="${f.id}"]`), WAIT), `the form's builder opens (the page shows: ${await words(page)})`);
      expect.ok(await openPanel(page, 'keys'), 'Ctrl/Cmd+J opens the panel');
      const typed = 'Make the button say Book my class';
      await box(page).fill(typed);
      await box(page).press('Escape');
      expect.ok(await closed(page), 'Esc closes it');
      await page.getByTestId('form-ask-ai').click();
      expect.ok(await shows(box(page), 15_000), 'Ask AI opens the panel');
      expect.ok(await until(async () => (await page.getByTestId('assistant-chip').count()) === 1, 10_000), "the form's chip shows");
      expect.equal(await box(page).inputValue(), typed, 'the words typed before are kept');
      await page.getByTestId('form-ask-ai').click();
      await page.waitForTimeout(500);
      expect.equal(await box(page).inputValue(), typed, 'Ask AI with the panel open keeps them too');
    } finally {
      await page.context().close();
    }
  },

  async "a Design idea's words closed unsent do not follow to another screen without their chip"({ h, expect }) {
    const f = await form(h, expect, 'Harbour Pilates trial class', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const { page, at } = await appPage(h, USER);
    try {
      await page.goto(`${at(`sites/${f.projectId}`)}?view=design`);
      const idea = page.getByTestId('design-ask-idea').first();
      expect.ok(await shows(idea, WAIT), `the Design part offers ideas (the page shows: ${await words(page)})`);
      await idea.click();
      expect.ok(await shows(box(page), 10_000), 'the idea opens the panel');
      const prefilled = await box(page).inputValue();
      expect.ok(prefilled.startsWith('Restyle this form: '), `the idea's words are in the box (${prefilled})`);
      await box(page).press('Escape');
      expect.ok(await closed(page), 'Esc closes it, unsent');
      await toContacts(page);
      expect.ok(await openPanel(page, 'keys'), 'Ctrl/Cmd+J opens the panel on Contacts');
      const chips = await page.getByTestId('assistant-chip').count();
      const now = await box(page).inputValue();
      expect.ok(!(chips === 0 && now.startsWith('Restyle this form: ')), `on Contacts the box holds "${now}" with ${chips} chip(s): the form's words without the form`);
    } finally {
      await page.context().close();
    }
  },

  async "a form's chip closed with Ctrl/Cmd+J does not come back on another screen"({ h, expect }) {
    const f = await form(h, expect, 'Harbour Pilates trial class', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const { page, at } = await appPage(h, USER);
    try {
      await page.goto(`${at(`sites/${f.projectId}`)}?view=fields`);
      expect.ok(await shows(page.locator(`[data-testid="form-builder"][data-form-id="${f.id}"]`), WAIT), `the form's builder opens (the page shows: ${await words(page)})`);
      await page.getByTestId('form-ask-ai').click();
      expect.ok(await shows(box(page), 15_000), 'Ask AI opens the panel');
      expect.ok(await until(async () => (await page.getByTestId('assistant-chip').count()) === 1, 10_000), "the form's chip shows");
      await page.keyboard.press('ControlOrMeta+j');
      expect.ok(await closed(page), 'Ctrl/Cmd+J closes it');
      await toContacts(page);
      expect.ok(await openPanel(page, 'keys'), 'Ctrl/Cmd+J opens the panel on Contacts');
      await page.waitForTimeout(500);
      const chips = await page.getByTestId('assistant-chip').allInnerTexts();
      expect.equal(chips, [], "on Contacts the box carries no chip of the form left behind");
    } finally {
      await page.context().close();
    }
  },

  async 'on a phone: the panel empty with its suggestions'({ h, expect }) {
    await funded(h, expect);
    const { page, path } = await acmePage(h, PHONE);
    try {
      await page.goto(path('home'));
      await page.waitForLoadState('networkidle');
      const toggle = page.getByTestId('assistant-toggle');
      const reach = await onScreen(toggle, 'the Assistant button');
      if (reach === null) await toggle.click();
      else await page.keyboard.press('ControlOrMeta+j');
      expect.ok(await shows(box(page), WAIT), 'the panel opens');
      await shows(page.getByTestId('assistant-suggestions'), WAIT);
      await shoot(page, '1-empty-suggestions');
      const found = problems([
        reach,
        await onScreen(page.getByTestId('assistant-close'), 'the close button'),
        await onScreen(page.getByTestId('assistant-suggestion').last(), 'the last suggestion'),
        await onScreen(box(page), 'the box'),
        await onScreen(page.getByTestId('assistant-send'), 'the send button'),
        await onScreen(page.getByTestId('assistant-voice'), 'the mic'),
        await onScreen(page.getByTestId('assistant-model'), 'the model button'),
        await onScreen(page.getByTestId('assistant-new-chat'), 'New chat'),
        await noSideways(page, 'the panel'),
      ]);
      expect.equal(found, [], 'every part of the empty panel is on screen and reachable');
    } finally {
      await page.context().close();
    }
  },

  async "on a phone: the panel with a form's chip and several lines"({ h, expect }) {
    const f = await form(h, expect, 'Harbour Pilates trial class for new members this spring', [{ key: 'email', label: 'Email', type: 'email', required: true }]);
    const { page, at } = await appPage(h, USER);
    try {
      await page.setViewportSize(PHONE);
      await page.goto(`${at(`sites/${f.projectId}`)}?view=fields`);
      expect.ok(await shows(page.locator(`[data-testid="form-builder"][data-form-id="${f.id}"]`), WAIT), `the form's builder opens (the page shows: ${await words(page)})`);
      const ask = page.getByTestId('form-ask-ai');
      const reach = await onScreen(ask, "the form's Ask AI");
      await ask.click({ timeout: WAIT });
      expect.ok(await shows(box(page), 15_000), 'Ask AI opens the panel');
      await box(page).fill(['Make it calmer and friendlier.', 'Ask for the phone number too,', 'and say the first class is free.', 'Keep the button green.'].join('\n'));
      await shoot(page, '2-chip-and-lines');
      const found = problems([
        reach,
        await onScreen(page.getByTestId('assistant-chip'), 'the chip'),
        await onScreen(page.getByTestId('assistant-chip-remove'), "the chip's remove button"),
        await onScreen(box(page), 'the box'),
        await onScreen(page.getByTestId('assistant-send'), 'the send button'),
        await onScreen(page.getByTestId('assistant-voice'), 'the mic'),
        await onScreen(page.getByTestId('assistant-model'), 'the model button'),
        await onScreen(page.getByTestId('assistant-close'), 'the close button'),
        await noSideways(page, 'the panel with a chip'),
      ]);
      expect.equal(found, [], 'the chip, the lines and the buttons are on screen and reachable');
    } finally {
      await page.context().close();
    }
  },

  async "on a phone: an answer's change row with its Undo, and the model menu open"({ h, expect }) {
    await funded(h, expect);
    const a = await ada(h, expect, { city: 'Lyon' });
    const { page, path } = await acmePage(h, PHONE);
    try {
      await page.goto(path('home'));
      await page.waitForLoadState('networkidle');
      await page.keyboard.press('ControlOrMeta+j');
      expect.ok(await shows(box(page), WAIT), 'the panel opens');
      const mode = page.getByTestId('assistant-mode');
      if ((await mode.count()) > 0 && (await mode.getAttribute('aria-pressed')) !== 'true' && (await mode.isEnabled())) await mode.click();
      script(h, [
        { tool: 'contacts.update', input: { id: a.id, city: 'Paris' } },
        { tool: 'records.tags.add', input: { recordId: a.id, tags: ['spring-open-day-follow-up-harbour-pilates-members'] } },
        { tool: 'contacts.get', input: { id: a.id } },
        { text: 'Ada now lives in Paris and has the tag for the spring open day.' },
      ]);
      await box(page).fill('Move Ada to Paris and tag her for the open day');
      await page.getByTestId('assistant-send').click();
      const answer = page.getByTestId('assistant-turn-assistant').last();
      const changes = answer.getByTestId('assistant-change');
      const two = await until(async () => (await changes.count()) === 2, WAIT);
      if (!two) await shoot(page, '3-answer-not-shown');
      expect.ok(two, `the answer lists its two changes (the panel shows: ${(await panel(page).innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600)})`);
      await changes.last().scrollIntoViewIfNeeded();
      await shoot(page, '3-answer-change-undo');
      const labelWidths = await changes.evaluateAll((rows) =>
        rows.map((r) => (r as unknown as { querySelector(s: string): { getBoundingClientRect(): { width: number } } | null }).querySelector('.truncate')?.getBoundingClientRect().width ?? 0),
      );
      const answerFound = problems([
        await onScreen(changes.first(), 'the first change row'),
        await onScreen(changes.first().getByTestId('assistant-change-undo'), "the first change's Undo"),
        await onScreen(changes.last().getByTestId('assistant-change-undo'), "the second change's Undo"),
        await onScreen(answer.getByTestId('assistant-steps-toggle'), 'the folded reads'),
        await onScreen(answer.getByTestId('assistant-copy'), 'Copy'),
        ...labelWidths.map((w, i) => (w < 60 ? `change row ${i + 1}: its words squeezed to ${Math.round(w)}px` : null)),
        await noSideways(page, 'the answer'),
      ]);

      await page.getByTestId('assistant-model').click();
      const menu = page.getByTestId('assistant-model-menu');
      expect.ok(await shows(menu, 10_000), 'the model menu opens');
      await shows(page.getByTestId('assistant-model-larger'), WAIT);
      await shoot(page, '4-model-menu');
      const menuFound = problems([
        await onScreen(menu, 'the model menu'),
        await onScreen(page.getByTestId('assistant-model-everyday'), 'Everyday'),
        await onScreen(page.getByTestId('assistant-model-larger'), 'Larger'),
        await noSideways(page, 'the model menu'),
      ]);
      expect.equal([...answerFound, ...menuFound], [], 'the change rows, their Undo and the model menu are on screen and reachable');
    } finally {
      await page.context().close();
    }
  },

  async "on a phone: the AI image dialog's box and its mic"({ h, expect }) {
    await funded(h, expect);
    const { page, path } = await acmePage(h, PHONE);
    try {
      await page.goto(path('media'));
      const open = page.getByTestId('media-ai');
      const reach = await shows(open, WAIT) ? await onScreen(open, 'the AI image button') : 'the AI image button: not shown';
      await open.click({ timeout: WAIT });
      const dialog = page.getByTestId('media-ai-dialog');
      expect.ok(await shows(dialog, WAIT), 'the dialog opens');
      await page.getByTestId('media-ai-prompt').fill('A bright photo of a plumber fixing a sink in a sunny kitchen, wide angle, morning light');
      await shoot(page, '5-ai-image-dialog');
      const found = problems([
        reach,
        await onScreen(page.getByTestId('media-ai-prompt'), 'the box'),
        await onScreen(page.getByTestId('media-ai-voice'), 'the mic'),
        await noSideways(page, 'the dialog'),
      ]);
      expect.equal(found, [], "the dialog's box and mic are on screen and reachable");
    } finally {
      await page.context().close();
    }
  },
};

export default checks;
