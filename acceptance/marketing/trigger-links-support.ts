// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { sms, smsTo } from '../_support/messaging.ts';
import { open } from '../_support/sites.ts';
import { M, SAM, done, poll, rest } from './helpers.ts';

export const MENU = 'https://acme.example/menu';
export const BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

export async function triggerLink(h: Harness, expect: Expect, name: string, url = MENU, extra: Record<string, unknown> = {}) {
  const made = await done(expect, rest(h, SAM), M.TriggerLinkCreate, { kind: 'trigger', name: `${name} ${Date.now().toString(36)}`, destination: { url }, ...extra }, `making the trigger link '${name}'`);
  if (!made.link) throw new Error('no link was made');
  return made.link;
}

export async function leadsTo(h: Harness, url: string, from: { userAgent?: string; address?: string } = {}): Promise<string | null> {
  const shown = await open(h, url, { 'user-agent': from.userAgent ?? BROWSER, ...(from.address === undefined ? {} : { 'x-forwarded-for': from.address }) });
  return shown.status >= 300 && shown.status < 400 ? shown.response.headers.get('location') : null;
}

export async function inAnSms(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, link: { shortUrl: string }): Promise<string> {
  const mark = h.fakes.sms.sent.length;
  await sms(h, expect, contact.id, `Our new menu is out: ${link.shortUrl}`);
  const got = await poll(async () => {
    await h.engine?.settle();
    return smsTo(h, mark, contact.phone ?? '')[0] ?? null;
  }, 'the SMS to Ada at the fake provider');
  const code = new URL(link.shortUrl).pathname;
  const own = got.body.split(/\s+/).find((word) => word.includes(code)) ?? '';
  expect.ok(own.startsWith(link.shortUrl) && own !== link.shortUrl, `the SMS holds Ada's own address for the link, not its shared one (${got.body})`);
  return own;
}

