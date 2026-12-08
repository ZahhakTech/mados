// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { A, adAccount, fakeAds } from './ads-support.ts';
import { day, must, netAd, running } from './ad-levels-support.ts';
import { SAM, done, rest } from './helpers.ts';

export const WAIT = 20_000;

export async function adManager(h: Harness, who: string, query = '', subAccount = 'Acme'): Promise<{ page: BrowserPage; base: string }> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount });
  const base = browser.path(subAccount, 'marketing/ads');
  await page.goto(`${base}${query}`);
  await page.getByTestId('ad-manager').waitFor({ state: 'visible', timeout: WAIT });
  return { page, base };
}

export async function choose(page: BrowserPage, testId: string, option: string): Promise<void> {
  await page.getByTestId(testId).click({ timeout: WAIT });
  await page.getByRole('option', { name: option, exact: true }).click({ timeout: WAIT });
}

export async function spentOn(h: Harness, expect: Expect, days: readonly [string, Parameters<typeof day>[1]][], name?: string) {
  const { account, ref } = await adAccount(h, expect);
  const b = await running(h, expect, account.id, name === undefined ? {} : { name });
  const ad = must(b.ads[0], 'the ad');
  fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, days.map(([d, f]) => day(d, f)));
  await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read of the figures');
  return { account, ref, campaign: b.campaign, ad };
}

export function shownNumber(text: string): number | null {
  const plain = text.trim();
  if (plain === '' || plain === '—' || plain === '-') return null;
  const digits = plain.replace(/[^0-9.\-]/g, '');
  return digits === '' ? Number.NaN : Number(digits);
}
