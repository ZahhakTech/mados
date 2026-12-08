// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { BrowserPage, HarnessBrowser } from '../src/browser.ts';
import {
  COMBOS,
  KIM,
  OVERLAY,
  PHONES,
  USER,
  assignedTo,
  attentionForAdmin,
  byId,
  closeOverlay,
  closing,
  emailThread,
  ok,
  opened,
  opensOnTap,
  reach,
  rest,
  settled,
  shot,
  shows,
  sideways,
  small,
  tapped,
  textThread,
  userIdOf,
  visible,
  whatsappThread,
  type Reach,
  type Size,
  type Theme,
} from './attack-phone-web.ts';

let h: Harness;
let browser: HarnessBrowser;
let adminCounts = { attention: 0, unread: 0 };
let samUnread = 0;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  adminCounts = { attention: await attentionForAdmin(h), unread: await assignedTo(h, 'Acme Admin', 12) };
  samUnread = await assignedTo(h, USER, 2);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const TOOLS = ['snippets-open', 'merge-fields-open', 'emoji-open', 'composer-write-ai-open', 'payment-link-open', 'trigger-link-open'] as const;

const PINNED_SMALL = ['contact sheet', 'tool composer-write-ai-open'];

function oneRow(rs: readonly (Reach | null)[]): boolean {
  const present = rs.filter((r): r is Reach => r !== null);
  if (present.length !== rs.length) return false;
  const centres = present.map((r) => r.y + r.h / 2);
  return Math.max(...centres) - Math.min(...centres) <= 4;
}

const onScreen = (r: Reach | null, width: number) => r !== null && r.onTop && r.x >= -0.5 && r.right <= width + 0.5;

async function sendRow(page: BrowserPage): Promise<Record<'tools' | 'attach' | 'schedule' | 'send', Reach | null>> {
  return { tools: await reach(page, byId('composer-tools')), attach: await reach(page, byId('attach-open')), schedule: await reach(page, byId('schedule-open')), send: await reach(page, byId('composer-send')) };
}

const rowHolds = (row: Record<'attach' | 'schedule' | 'send', Reach | null>, width: number) =>
  oneRow([row.attach, row.schedule, row.send]) && [row.attach, row.schedule, row.send].every((r) => r !== null && onScreen({ ...r, onTop: r.onTop || r.disabled }, width));

interface Screen {
  name: string;
  sideways: string[];
  small: string[];
}

interface Walk {
  coarse: boolean;
  theme: Theme;
  screens: Screen[];
  missing: string[];
}

async function walkInbox(size: Size, theme: Theme): Promise<Walk> {
  const text = await textThread(h);
  const email = await emailThread(h);
  const { page, coarse, theme: shown } = await opened(browser, 'conversations', { size, theme });
  const screens: Screen[] = [];
  const missing: string[] = [];
  const look = async (name: string, within: string | null) => {
    await settled(page);
    screens.push({ name, sideways: await sideways(page), small: await small(page, within) });
    await shot(page, `inbox-${name}-${size.width}-${theme}`);
  };
  const overlay = async (name: string, id: string) => {
    const got = await opensOnTap(page, page.getByTestId(id).first());
    if (!got.opened) {
      missing.push(`${name} (${id}: ${JSON.stringify(got)})`);
      return;
    }
    await look(name, OVERLAY);
    await closeOverlay(page);
  };
  try {
    await visible(page.getByTestId('conversation-row').first());
    await look('inbox list', null);
    await overlay('filters', 'inbox-filters');
    await overlay('sort', 'inbox-sort');
    await overlay('views', 'inbox-views');
    if (await tapped(page.getByTestId('conversation-pick').first())) {
      await visible(page.getByTestId('bulk-bar'));
      await look('bulk bar', null);
      await overlay('bulk export', 'bulk-export');
      await tapped(page.getByTestId('conversation-pick').first());
    } else missing.push('bulk bar');

    await page.goto(browser.path('Acme', `conversations/${text.conversationId}`));
    await visible(page.getByTestId('composer-body'));
    await look('conversation', null);
    await overlay('conversation menu', 'conversation-actions');
    if ((await opensOnTap(page, page.getByTestId('conversation-actions'))).opened && (await visible(page.getByTestId('menu-assign-to'), 3_000))) {
      await page.getByTestId('menu-assign-to').tap();
      await visible(page.getByTestId('assign-dialog'));
      await look('assign dialog', OVERLAY);
      await closeOverlay(page);
    } else {
      missing.push('assign dialog');
      await closeOverlay(page);
    }
    await overlay('snooze', 'snooze');
    if (await tapped(page.getByTestId('contact-open-panel'))) {
      await visible(page.getByTestId('contact-sheet'));
      await settled(page, 1_500);
      await look('contact sheet', OVERLAY);
      await closeOverlay(page);
    } else missing.push('contact sheet');
    if (await tapped(page.getByTestId('composer-tools'), 3_000)) await look('reply tools', null);
    else missing.push('reply tools');
    await page.getByTestId('composer-body').fill('Following up on the plan.');
    for (const id of [...TOOLS, 'attach-open', 'schedule-open', 'reply-channel']) await overlay(`tool ${id}`, id);

    await page.goto(browser.path('Acme', `conversations/${email.conversationId}`));
    await visible(page.locator('[data-testid="composer-body"][data-editor="email"]'));
    await look('email conversation', null);
    if (await tapped(page.getByTestId('composer-tools'), 3_000)) await look('email tools', null);
    else missing.push('email tools');

    await page.goto(browser.path('Acme', 'conversations'));
    await visible(page.getByTestId('conversation-row').first());
    if (await tapped(page.getByTestId('notifications'))) {
      await visible(page.getByTestId('notifications-list'));
      await look('notifications', OVERLAY);
      await closeOverlay(page);
    } else missing.push('notifications');
    await overlay('needs attention', 'needs-attention');
    return { coarse, theme: shown, screens, missing };
  } finally {
    await closing(page);
  }
}

const walks = new Map<string, Promise<Walk>>();
const walkOf = (size: Size, theme: Theme) => {
  const key = `${size.width} ${theme}`;
  let walk = walks.get(key);
  if (!walk) {
    walk = walkInbox(size, theme);
    walks.set(key, walk);
  }
  return walk;
};

describe.each(COMBOS)('at $name', ({ size, theme, name }) => {
  it(`regression: the reply box at ${name} keeps its tools behind More tools, with Attach, Schedule and Send on one row, and every tool opens from there on a text, on WhatsApp and on email`, async () => {
    const text = await textThread(h);
    const whatsapp = await whatsappThread(h);
    const email = await emailThread(h);
    const { page, coarse, theme: shown } = await opened(browser, `conversations/${text.conversationId}`, { size, theme });
    const seen: Record<string, unknown> = {};
    try {
      await visible(page.getByTestId('composer-body'));
      await settled(page);
      const row = await sendRow(page);
      const showingFirst: string[] = [];
      for (const id of [...TOOLS, 'composer-dictate']) if (await shows(page, byId(id))) showingFirst.push(id);
      await shot(page, `tools-closed-${size.width}-${theme}`);
      await page.getByTestId('composer-body').fill('Following up on the plan.');
      const moreTools = await tapped(page.getByTestId('composer-tools'), 3_000);
      const expanded = (await page.getByTestId('composer-tools').getAttribute('aria-expanded').catch(() => null)) === 'true';
      await shot(page, `tools-open-${size.width}-${theme}`);
      const opens: Record<string, boolean> = {};
      for (const id of TOOLS) {
        opens[id] = moreTools && (await opensOnTap(page, page.getByTestId(id).first())).opened;
        await closeOverlay(page);
      }
      const dictation = moreTools && (await shows(page, byId('composer-dictate')));
      for (const id of ['attach-open', 'schedule-open']) {
        opens[id] = (await opensOnTap(page, page.getByTestId(id).first())).opened;
        await closeOverlay(page);
      }
      const t = { row, showingFirst, moreTools, expanded, opens, dictation };
      seen['text'] = t;

      await page.goto(browser.path('Acme', `conversations/${whatsapp.conversationId}`));
      await visible(page.getByTestId('composer-body'));
      const templatesFirst = await shows(page, byId('templates-open'));
      const waTools = await tapped(page.getByTestId('composer-tools'), 3_000);
      const templates = waTools && (await opensOnTap(page, page.getByTestId('templates-open'))).opened;
      await closeOverlay(page);
      seen['whatsapp'] = { templatesFirst, waTools, templates };

      await page.goto(browser.path('Acme', `conversations/${email.conversationId}`));
      await visible(page.locator('[data-testid="composer-body"][data-editor="email"]'));
      await page.getByTestId('composer-body').tap();
      await page.keyboard.type('Thursday at 3pm works.');
      await settled(page);
      const emailRow = await sendRow(page);
      const formatFirst = await shows(page, byId('format-bold'));
      const emailTools = await tapped(page.getByTestId('composer-tools'), 3_000);
      const formatShown = emailTools && (await visible(page.getByTestId('format-bold'), 3_000));
      await page.getByTestId('composer-body').tap();
      const bold = formatShown && (await tapped(page.getByTestId('format-bold'))) && (await page.getByTestId('format-bold').getAttribute('aria-pressed')) === 'true';
      const emailOpens: Record<string, boolean> = {};
      for (const id of ['snippets-open', 'merge-fields-open', 'emoji-open']) {
        emailOpens[id] = emailTools && (await opensOnTap(page, page.getByTestId(id).first())).opened;
        await closeOverlay(page);
      }
      await shot(page, `email-tools-open-${size.width}-${theme}`);
      seen['email'] = { emailRow, formatFirst, emailTools, formatShown, bold, emailOpens };

      expect(
        {
          coarse,
          theme: shown,
          text: {
            toolsHiddenFirst: t.showingFirst,
            moreToolsOnTop: onScreen(t.row.tools, size.width),
            attachScheduleSendOneRow: rowHolds(t.row, size.width),
            opens: t.opens,
            dictationShown: t.dictation,
          },
          whatsapp: { templatesHiddenFirst: !templatesFirst, templatesOpen: templates },
          email: { attachScheduleSendOneRow: rowHolds(emailRow, size.width), formattingHiddenFirst: !formatFirst, formattingShown: formatShown, boldWorks: bold, opens: emailOpens },
        },
        JSON.stringify(seen),
      ).toEqual({
        coarse: true,
        theme,
        text: {
          toolsHiddenFirst: [],
          moreToolsOnTop: true,
          attachScheduleSendOneRow: true,
          opens: Object.fromEntries([...TOOLS, 'attach-open', 'schedule-open'].map((id) => [id, true])),
          dictationShown: true,
        },
        whatsapp: { templatesHiddenFirst: true, templatesOpen: true },
        email: { attachScheduleSendOneRow: true, formattingHiddenFirst: true, formattingShown: true, boldWorks: true, opens: { 'snippets-open': true, 'merge-fields-open': true, 'emoji-open': true } },
      });
    } finally {
      await closing(page);
    }
  }, 5 * 60_000);

  it(`regression: at ${name} the conversation's menu assigns it to another teammate: Assign to someone lists the team, a tap on Kim assigns it to Kim, and the menu then names Kim`, async () => {
    const { conversationId } = await textThread(h);
    const before = ok<{ assigneeId: string | null }>(await rest(h).call('conversations.get', { id: conversationId, markRead: false }), 'reading the conversation').assigneeId;
    const { page, coarse, theme: shown } = await opened(browser, `conversations/${conversationId}`, { size, theme });
    try {
      await visible(page.getByTestId('composer-body'));
      const menu = (await opensOnTap(page, page.getByTestId('conversation-actions'))).opened;
      const item = await reach(page, byId('menu-assign-to'));
      const itemSaysBefore = item ? (await page.getByTestId('menu-assign-to').innerText()).replace(/\s+/g, ' ') : null;
      const headerPicker = await shows(page, byId('assign'));
      let dialog = false;
      let people: string[] = [];
      let picked = false;
      if (item) {
        await page.getByTestId('menu-assign-to').tap();
        dialog = await visible(page.getByTestId('assign-dialog'));
        people = (await page.getByTestId('assign-person').allInnerTexts()).map((s) => s.trim().split('\n').pop() ?? '');
        await shot(page, `assign-dialog-${size.width}-${theme}`);
        picked = await tapped(page.getByTestId('assign-person').filter({ hasText: /Kim$/ }).first());
      } else {
        await closeOverlay(page);
      }
      const kim = userIdOf(h, KIM);
      let assignee = before;
      for (let i = 0; i < 60 && assignee !== kim; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        assignee = ok<{ assigneeId: string | null }>(await rest(h).call('conversations.get', { id: conversationId, markRead: false }), 'reading the conversation').assigneeId;
      }
      const closed = !(await shows(page, byId('assign-dialog')));
      await settled(page, 500);
      await opensOnTap(page, page.getByTestId('conversation-actions'));
      const itemSaysAfter = (await shows(page, byId('menu-assign-to'))) ? (await page.getByTestId('menu-assign-to').innerText()).replace(/\s+/g, ' ') : null;
      await shot(page, `assigned-to-kim-${size.width}-${theme}`);
      const seen = { before, menu, item, itemSaysBefore, headerPicker, dialog, people, picked, assignee, closed, itemSaysAfter };
      expect(
        {
          coarse,
          theme: shown,
          menu,
          itemOnScreen: onScreen(item, size.width),
          dialog,
          kimListed: people.includes('Kim'),
          assignedToKim: assignee === kim,
          dialogClosed: closed,
          menuNamesKim: itemSaysAfter?.includes('Kim') ?? false,
        },
        JSON.stringify(seen),
      ).toEqual({ coarse: true, theme, menu: true, itemOnScreen: true, dialog: true, kimListed: true, assignedToKim: true, dialogClosed: true, menuNamesKim: true });
    } finally {
      await closing(page);
    }
  }, 5 * 60_000);

  it(`regression: no screen of the inbox or Notifications at ${name} scrolls sideways, and no menu, popover, sheet or dialog runs past the screen's sides`, async () => {
    const walk = await walkOf(size, theme);
    expect(
      { coarse: walk.coarse, theme: walk.theme, missing: walk.missing, sideways: walk.screens.filter((s) => s.sideways.length).map((s) => `${s.name}: ${s.sideways.join('; ')}`) },
      JSON.stringify({ samUnread, screens: walk.screens.map((s) => s.name) }),
    ).toEqual({ coarse: true, theme, missing: [], sideways: [] });
  }, 8 * 60_000);

  it(`regression: the controls on the inbox's screens at ${name} take taps of 44 pixels or more (a small control's tap area counted), the contact sheet and the Write with AI box aside (pinned below)`, async () => {
    const walk = await walkOf(size, theme);
    expect(
      { coarse: walk.coarse, theme: walk.theme, missing: walk.missing, small: walk.screens.filter((s) => s.small.length && !PINNED_SMALL.includes(s.name)).map((s) => `${s.name}: ${s.small.join('; ')}`) },
      JSON.stringify({ screens: walk.screens.map((s) => s.name) }),
    ).toEqual({ coarse: true, theme, missing: [], small: [] });
  }, 8 * 60_000);

  it(`regression: the top bar at ${name} keeps its controls on one row inside the screen, with Needs attention's count and Notifications' two-figure count showing`, async () => {
    const { page, coarse, theme: shown } = await opened(browser, 'conversations', { size, theme, as: 'Acme Admin' });
    try {
      await visible(page.getByTestId('conversation-row').first());
      const counted = async (id: string) => {
        for (let i = 0; i < 80; i++) {
          const text = (await page.getByTestId(id).innerText().catch(() => '')).trim();
          if (/\d/.test(text)) return text;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return '';
      };
      const counts = { attention: await counted('needs-attention'), notifications: await counted('notifications') };
      await settled(page);
      const ids = ['menu-toggle', 'search-button', 'softphone-toggle', 'assistant-toggle', 'needs-attention', 'notifications', 'account-menu'];
      const controls: Record<string, Reach | null> = {};
      for (const id of ids) controls[id] = await reach(page, byId(id));
      await shot(page, `top-bar-${size.width}-${theme}`);
      const present = Object.values(controls).filter((r): r is Reach => r !== null);
      expect(
        {
          coarse,
          theme: shown,
          counts: { attention: counts.attention !== '', notifications: /\d\d/.test(counts.notifications) },
          controls: ids.filter((id) => controls[id] !== null),
          oneRow: oneRow(present),
          inside: present.every((r) => onScreen(r, size.width)),
        },
        JSON.stringify({ adminCounts, counts, controls }),
      ).toEqual({ coarse: true, theme, counts: { attention: true, notifications: true }, controls: ids, oneRow: true, inside: true });
    } finally {
      await closing(page);
    }
  }, 5 * 60_000);
});

describe('found at phone width', () => {
  it("regression: at 360 light the contact sheet's controls (Owner, Followers, Add a tag, Add an email, Add a phone, Activity log, the DND tab) take taps of 44 pixels or more", async () => {
    const walk = await walkOf(PHONES[1] ?? { width: 360, height: 780 }, 'light');
    const sheet = walk.screens.find((s) => s.name === 'contact sheet');
    expect({ coarse: walk.coarse, shown: sheet !== undefined, small: sheet?.small ?? null }).toEqual({ coarse: true, shown: true, small: [] });
  }, 8 * 60_000);

  it("regression: at 360 light the Write with AI box opened from More tools takes taps of 44 pixels or more (Tone, Length, Speak, Send, Shorter, Longer, Clearer, Fix spelling, Translate)", async () => {
    const walk = await walkOf(PHONES[1] ?? { width: 360, height: 780 }, 'light');
    const box = walk.screens.find((s) => s.name === 'tool composer-write-ai-open');
    expect({ coarse: walk.coarse, shown: box !== undefined, small: box?.small ?? null }).toEqual({ coarse: true, shown: true, small: [] });
  }, 8 * 60_000);

  it('regression: with words in a text at 390 and 360 (light), Attach, Schedule and Send stay on one row beside the character count', async () => {
    const seen: Record<string, unknown> = {};
    const verdict: Record<string, boolean> = {};
    for (const size of PHONES) {
      const { conversationId } = await textThread(h);
      const { page, coarse } = await opened(browser, `conversations/${conversationId}`, { size, theme: 'light' });
      try {
        await visible(page.getByTestId('composer-body'));
        await page.getByTestId('composer-body').fill('Following up on the plan.');
        await settled(page);
        const row = await sendRow(page);
        await shot(page, `bug-send-row-${size.width}`);
        seen[String(size.width)] = row;
        verdict[String(size.width)] = coarse && rowHolds(row, size.width);
      } finally {
        await closing(page);
      }
    }
    expect(verdict, JSON.stringify(seen)).toEqual({ '390': true, '360': true });
  }, 5 * 60_000);
});
