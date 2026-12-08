// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import {
  OVERLAY,
  THEMES,
  assignedTo,
  attentionForAdmin,
  byId,
  closeOverlay,
  closing,
  opened,
  reach,
  reachPart,
  recordedCalls,
  settled,
  shot,
  shows,
  sideways,
  textThread,
  visible,
  type Reach,
} from './attack-phone-web.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  await recordedCalls(h, 2);
  await attentionForAdmin(h);
  await assignedTo(h, 'Acme Admin', 2);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const WIDTH = 1440;
const TOOLS = ['snippets-open', 'merge-fields-open', 'emoji-open', 'composer-write-ai-open', 'payment-link-open', 'trigger-link-open', 'composer-dictate', 'attach-open'];
const shown = (r: Reach | null) => r !== null && r.onTop && r.x >= 0 && r.right <= WIDTH;

async function opensOnClick(page: BrowserPage, id: string): Promise<boolean> {
  const trigger = page.getByTestId(id).first();
  if (!(await visible(trigger, 5_000))) return false;
  await trigger.click({ timeout: 5_000 });
  for (let i = 0; i < 40; i++) {
    const controls = await trigger.getAttribute('aria-controls');
    if ((await trigger.getAttribute('aria-expanded')) === 'true' && controls !== null && (await page.locator(`[id="${controls}"]`).isVisible())) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe.each(THEMES)('on a desktop, %s', (theme) => {
  it(`a conversation at 1440 ${theme}: the tools in the row with no More tools button, Schedule named by its label, Send's hint naming Enter, the header's Assigned to picker and no Assign to someone in the menu, the Channel in words, an eight-wide emoji grid, and a keyboard over the page moves nothing`, async () => {
    const { conversationId } = await textThread(h);
    const { page, coarse, theme: seenTheme } = await opened(browser, `conversations/${conversationId}`, { theme, desktop: true });
    try {
      await visible(page.getByTestId('composer-body'));
      await settled(page);
      const tools: Record<string, boolean> = {};
      for (const id of TOOLS) tools[id] = shown(await reach(page, byId(id)));
      const moreTools = await shows(page, byId('composer-tools'));
      const schedule = await page.getByTestId('schedule-open').getAttribute('aria-label');
      const sendHint = await page.getByTestId('composer-send').getAttribute('title');
      const placeholder = await page.getByTestId('composer-body').getAttribute('placeholder');
      const channel = (await page.getByTestId('thread-header').innerText()).includes('SMS');
      const picker = shown(await reach(page, byId('assign')));
      const sendBefore = await reach(page, byId('composer-send'));
      await page.evaluate('window.__phoneWeb.keyboard(300)');
      await settled(page, 500);
      const sendUnder = await reach(page, byId('composer-send'));
      await page.evaluate('window.__phoneWeb.keyboard(0)');
      await settled(page);
      await shot(page, `desktop-conversation-${theme}`);
      const menu = await opensOnClick(page, 'conversation-actions');
      const assignToSomeone = await shows(page, byId('menu-assign-to'));
      await closeOverlay(page);
      const emoji = await opensOnClick(page, 'emoji-open');
      const emojiColumns = await page.evaluate<number>(`(() => { const first = document.querySelector('[data-testid="emoji-option"]'); const grid = first && first.parentElement; return grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0; })()`);
      await shot(page, `desktop-emoji-${theme}`);
      await closeOverlay(page);
      const side = await sideways(page);
      expect(
        {
          coarse,
          theme: seenTheme,
          tools,
          moreTools,
          schedule,
          sendHint,
          channel,
          picker,
          keyboardMovesNothing: sendBefore !== null && sendUnder !== null && sendBefore.y === sendUnder.y,
          menu,
          assignToSomeone,
          emoji,
          emojiColumns,
          sideways: side,
        },
        JSON.stringify({ sendBefore, sendUnder, placeholder }),
      ).toEqual({
        coarse: false,
        theme,
        tools: Object.fromEntries(TOOLS.map((id) => [id, true])),
        moreTools: false,
        schedule: 'Schedule',
        sendHint: 'Enter sends; Shift and Enter starts a new line',
        channel: true,
        picker: true,
        keyboardMovesNothing: true,
        menu: true,
        assignToSomeone: false,
        emoji: true,
        emojiColumns: 8,
        sideways: [],
      });
    } finally {
      await closing(page);
    }
  }, 5 * 60_000);

  it(`the inbox and the call log at 1440 ${theme}: the Filters popover keeps its 384 pixels, the call log is a table with each call's Call back, recording and transcript, and nothing scrolls sideways`, async () => {
    const { page, theme: seenTheme } = await opened(browser, 'conversations', { theme, desktop: true });
    try {
      await visible(page.getByTestId('conversation-row').first());
      await settled(page);
      const listSideways = await sideways(page);
      await shot(page, `desktop-inbox-${theme}`);
      const filtersOpened = await opensOnClick(page, 'inbox-filters');
      const popover = await reach(page, '[data-radix-popper-content-wrapper] > [role="dialog"]');
      await shot(page, `desktop-filters-${theme}`);
      await closeOverlay(page);

      await page.goto(browser.path('Acme', 'conversations/calls'));
      await visible(page.getByTestId('call-row').first());
      await visible(page.getByTestId('transcript-open').first(), 10_000);
      await settled(page);
      const table = await shows(page, 'table [data-testid="call-row"]');
      const count = await page.getByTestId('call-row').count();
      const rows: { callBack: boolean; recording: boolean; transcript: boolean }[] = [];
      for (let i = 0; i < count; i++) {
        rows.push({
          callBack: shown(await reachPart(page, byId('call-row'), i, byId('call-back'))),
          recording: shown(await reachPart(page, byId('call-row'), i, byId('recording'))),
          transcript: shown(await reachPart(page, byId('call-row'), i, byId('transcript-open'))),
        });
      }
      const callsSideways = await sideways(page);
      await shot(page, `desktop-calls-${theme}`);
      expect(
        { theme: seenTheme, listSideways, filtersOpened, filtersWidth: popover?.w ?? 0, table, rows: rows.length >= 2, each: rows, callsSideways },
        JSON.stringify({ popover }),
      ).toEqual({ theme, listSideways: [], filtersOpened: true, filtersWidth: 384, table: true, rows: true, each: rows.map(() => ({ callBack: true, recording: true, transcript: true })), callsSideways: [] });
    } finally {
      await closing(page);
    }
  }, 5 * 60_000);

  it(`the top bar at 1440 ${theme} keeps Needs attention's and Notifications' counts beside their icons, in the row`, async () => {
    const { page, theme: seenTheme } = await opened(browser, 'conversations', { theme, desktop: true, as: 'Acme Admin' });
    try {
      await visible(page.getByTestId('conversation-row').first());
      const beside = async (id: string) => {
        for (let i = 0; i < 80; i++) {
          const got = await page.evaluate<{ placed: string; after: boolean } | null>(
            `(() => { const b = document.querySelector('[data-testid="${id}"]'); const badge = b && [...b.querySelectorAll('span')].find((s) => /\\d/.test(s.textContent || '') && !s.querySelector('span')); const icon = b && b.querySelector('svg'); if (!badge || !icon) return null; return { placed: getComputedStyle(badge).position, after: badge.getBoundingClientRect().left >= icon.getBoundingClientRect().right }; })()`,
          );
          if (got) return got;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return null;
      };
      const attention = await beside('needs-attention');
      const notifications = await beside('notifications');
      await shot(page, `desktop-top-bar-${theme}`);
      expect({ theme: seenTheme, attention, notifications, sideways: await sideways(page, OVERLAY) }).toEqual({
        theme,
        attention: { placed: 'static', after: true },
        notifications: { placed: 'static', after: true },
        sideways: [],
      });
    } finally {
      await closing(page);
    }
  }, 5 * 60_000);
});
