// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, M } from '../_support/marketing.ts';
import { done, rest } from '../_support/steps.ts';

export * from '../_support/marketing.ts';
export { ada, call, done, entries, forbidden, ident, lastEntry, loggedBy, mentions, poll, refused, rest, shaped, undoLast, withRole } from '../_support/steps.ts';
export { approve } from '../_support/steps.ts';

export async function noOtherAccounts(h: Harness, expect: Expect, subAccount = 'Acme', who = ADMIN): Promise<void> {
  const d = rest(h, who, subAccount);
  const { accounts } = await done(expect, d, M.AccountList, {}, 'listing social accounts');
  for (const a of accounts) if (a.status !== 'disconnected') await done(expect, d, M.AccountDisconnect, { id: a.id }, `disconnecting ${a.name}`);
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

export function tokenOf(url: string): string {
  const last = new URL(url).pathname.split('/').filter(Boolean).at(-1);
  if (!last) throw new Error(`no token in ${url}`);
  return decodeURIComponent(last);
}

export const LONG = ('Our new seasonal menu is out, with fresh bread every morning and soups made in house. ').repeat(6).slice(0, 400);
