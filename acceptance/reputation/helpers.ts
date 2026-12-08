// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import { ACCOUNT_TOOLS as NUMBER_ACCOUNT_TOOLS, channelAccount, smsTo } from '../_support/messaging.ts';
import { ADMIN, M, SAM, connectSite } from '../_support/marketing.ts';
import { done, rest } from '../_support/steps.ts';

export * from '../_support/marketing.ts';
export { ada, bob, call, cast, done, entries, forbidden, ident, lastEntry, loggedBy, mentions, poll, refused, rest, shaped, undoLast, withRole } from '../_support/steps.ts';
export { smsTo };

export const SMS_TOOLS = [...NUMBER_ACCOUNT_TOOLS, 'contacts.create'] as const;

export async function number(h: Harness, expect: Expect): Promise<void> {
  await channelAccount(h, expect, 'Acme main number');
}

export async function readyToAsk(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<void> {
  if (subAccount === 'Acme') await number(h, expect);
  else await channelAccount(h, expect, `${subAccount} main number`);
  const who = subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`;
  const { sources } = await done(expect, rest(h, who, subAccount), M.SourceList, { status: 'connected' }, 'listing connected review sites');
  if (sources.length === 0) await connectSite(h, expect, { who, subAccount, name: `${subAccount} on Fake Reviews` });
}

export async function onlyNewSites(h: Harness, expect: Expect, subAccount = 'Acme', who = ADMIN): Promise<void> {
  const d = rest(h, who, subAccount);
  const { sources } = await done(expect, d, M.SourceList, {}, 'listing review sites');
  for (const s of sources) if (s.status !== 'disconnected') await done(expect, d, M.SourceDisconnect, { id: s.id }, `disconnecting ${s.name}`);
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export async function ask(h: Harness, expect: Expect, contactId: string, d: Driver = rest(h, SAM), extra: Partial<In<typeof M.RequestSend>> = {}) {
  return done(expect, d, M.RequestSend, { contactId, channel: 'sms', ...extra }, 'sending a review request');
}

export const TEN = [5, 5, 5, 4, 4, 4, 3, 3, 3, 2].map((rating, i) => ({ rating, body: `Widget review ${i + 1}.`, author: `Guest ${i + 1}` }));

const widgetToken = (url: string) => decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');

export async function published(h: Harness, expect: Expect, sourceIds: string[], minRating = 4) {
  const made = await done(expect, rest(h, SAM), M.WidgetCreate, { name: `Reviews ${Date.now().toString(36)}`, sourceIds, minRating, maxReviews: 20, layout: 'grid' }, 'building a widget');
  return done(expect, rest(h, SAM), M.WidgetUpdate, { id: made.id, status: 'published' }, 'publishing it');
}

export async function shown(h: Harness, expect: Expect, url: string) {
  return done(expect, visitor(h), M.WidgetShow, { widget: widgetToken(url) }, 'a visitor loading the widget');
}
