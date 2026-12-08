// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { COMBOS, OVERLAY, byId, closeOverlay, closing, opened, reachPart, recordedCalls, settled, shot, sideways, small, tapped, visible, type Reach, type Size, type Theme } from './attack-phone-web.ts';

let h: Harness;
let browser: HarnessBrowser;
let calls = 0;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  browser = await h.browser();
  calls = (await recordedCalls(h, 3)).callIds.length;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ROW = byId('call-row');
const onScreen = (r: Reach | null, width: number) => r !== null && r.onTop && r.x >= -0.5 && r.right <= width + 0.5;

interface Row {
  callBack: Reach | null;
  recording: Reach | null;
  play: Reach | null;
  transcript: Reach | null;
}

interface Screen {
  name: string;
  sideways: string[];
  small: string[];
}

interface Seen {
  coarse: boolean;
  theme: Theme;
  rows: Row[];
  screens: Screen[];
  missing: string[];
}

async function walkCalls(size: Size, theme: Theme): Promise<Seen> {
  const { page, coarse, theme: shown } = await opened(browser, 'conversations/calls', { size, theme });
  const rows: Row[] = [];
  const screens: Screen[] = [];
  const missing: string[] = [];
  const look = async (name: string, within: string | null) => {
    await settled(page);
    screens.push({ name, sideways: await sideways(page), small: await small(page, within) });
    await shot(page, `calls-${name}-${size.width}-${theme}`);
  };
  try {
    await visible(page.getByTestId('call-row').first());
    await page.waitForFunction(`document.querySelectorAll('[data-testid="call-row"]').length >= ${calls}`, undefined, { timeout: 20_000 }).catch(() => undefined);
    await visible(page.getByTestId('transcript-open').first(), 10_000);
    const count = await page.getByTestId('call-row').count();
    for (let i = 0; i < count; i++) {
      await page.getByTestId('call-row').nth(i).scrollIntoViewIfNeeded();
      await settled(page, 100);
      rows.push({
        callBack: await reachPart(page, ROW, i, byId('call-back')),
        recording: await reachPart(page, ROW, i, byId('recording')),
        play: await reachPart(page, ROW, i, byId('recording-play')),
        transcript: await reachPart(page, ROW, i, byId('transcript-open')),
      });
    }
    await page.evaluate("document.getElementById('main')?.scrollTo(0, 0)");
    await look('call log', null);
    if (await tapped(page.getByTestId('transcript-open').first())) {
      await visible(page.getByRole('dialog'));
      await look('transcript', OVERLAY);
      await closeOverlay(page);
    } else missing.push('transcript');
    if (await tapped(page.getByTestId('softphone-toggle'))) {
      await visible(page.getByTestId('dialer'));
      await look('dialer', byId('softphone'));
      await tapped(page.getByTestId('softphone-close'));
    } else missing.push('dialer');
    return { coarse, theme: shown, rows, screens, missing };
  } finally {
    await closing(page);
  }
}

const walks = new Map<string, Promise<Seen>>();
const walkOf = (size: Size, theme: Theme) => {
  const key = `${size.width} ${theme}`;
  let walk = walks.get(key);
  if (!walk) {
    walk = walkCalls(size, theme);
    walks.set(key, walk);
  }
  return walk;
};

describe.each(COMBOS)('at $name', ({ size, theme, name }) => {
  it(`regression: the call log at ${name} shows each call's Call back, recording (with its play button) and transcript on screen, nothing cut off at the side`, async () => {
    const seen = await walkOf(size, theme);
    expect(
      {
        coarse: seen.coarse,
        theme: seen.theme,
        rows: seen.rows.length >= calls,
        each: seen.rows.map((r) => ({ callBack: onScreen(r.callBack, size.width), recording: onScreen(r.recording, size.width), play: onScreen(r.play, size.width), transcript: onScreen(r.transcript, size.width) })),
      },
      JSON.stringify(seen.rows),
    ).toEqual({
      coarse: true,
      theme,
      rows: true,
      each: seen.rows.map(() => ({ callBack: true, recording: true, play: true, transcript: true })),
    });
  }, 8 * 60_000);

  it(`regression: the call log, a call's transcript and the dialer at ${name} scroll nowhere sideways`, async () => {
    const seen = await walkOf(size, theme);
    expect(
      { coarse: seen.coarse, theme: seen.theme, missing: seen.missing, sideways: seen.screens.filter((s) => s.sideways.length).map((s) => `${s.name}: ${s.sideways.join('; ')}`) },
      JSON.stringify(seen.screens.map((s) => s.name)),
    ).toEqual({ coarse: true, theme, missing: [], sideways: [] });
  }, 8 * 60_000);

  it(`regression: the controls of the call log, a call's transcript and the dialer at ${name} take taps of 44 pixels or more`, async () => {
    const seen = await walkOf(size, theme);
    expect(
      { coarse: seen.coarse, theme: seen.theme, missing: seen.missing, small: seen.screens.filter((s) => s.small.length).map((s) => `${s.name}: ${s.small.join('; ')}`) },
      JSON.stringify(seen.screens.map((s) => s.name)),
    ).toEqual({ coarse: true, theme, missing: [], small: [] });
  }, 8 * 60_000);
});
