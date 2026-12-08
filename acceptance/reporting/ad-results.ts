// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { A, type LeadAd, fakeAds } from '../marketing/ads-support.ts';
import { ADMIN, done, poll, rest } from '../_support/steps.ts';

export const NEW_YORK = 'America/New_York';

export const nyDay = (h: Harness): string => new Intl.DateTimeFormat('en-CA', { timeZone: NEW_YORK }).format(new Date(h.clock.now()));

export async function newLeads(h: Harness, expect: Expect, lead: LeadAd, n: number, tag: string): Promise<number> {
  const emails = Array.from({ length: n }, (_, i) => `${tag}-${i + 1}@example.com`);
  for (const [i, email] of emails.entries()) fakeAds(h).answer(lead.ref, lead.adRef, { full_name: `Lead ${i + 1} Person`, email });
  await done(expect, rest(h, ADMIN), A.LeadSync, { adAccountId: lead.accountId }, 'the Admin reading the lead form');
  await h.clock.advance(65_000);
  const made = async () => {
    let found = 0;
    for (const email of emails) {
      const out = await rest(h, 'Sam').call(C.ContactList.name, { filter: { field: 'email', op: 'is', value: email }, limit: 2 });
      if (out.ok) found += C.ContactList.output.parse(out.data).contacts.length;
    }
    return found;
  };
  return poll(async () => ((await made()) >= n ? n : null), `the ${n} answers to make ${n} new Contacts`, 30_000).catch(made);
}
