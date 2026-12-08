// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { C, OWNER, done, rest, userId, withRole } from '../_support/steps.ts';
import { ADMIN, O, deals, pipeline } from '../_support/crm.ts';

async function heard(h: Harness, expect: Expect, who: string, fn: (seen: string[]) => Promise<void>): Promise<string[]> {
  const t = (await rest(h, who).call('live-updates.token', {}));
  expect.ok(t.ok, `${who} gets live updates tokens: ${JSON.stringify(t).slice(0, 200)}`);
  const tokens = t.ok ? (t.data as { feed: string; connectionToken: string; feedToken: string }) : { feed: '', connectionToken: '', feedToken: '' };
  const seen: string[] = [];
  const stop = await h.fakes.live.subscribe({ connectionToken: tokens.connectionToken, feedToken: tokens.feedToken, feed: tokens.feed }, (notice) => {
    for (const c of notice.changes) seen.push(`${c.kind}/${c.id}`);
    for (const k of notice.many) seen.push(`many:${k}`);
  });
  try {
    await fn(seen);
  } finally {
    stop();
  }
  return seen;
}

async function until(h: Harness, seen: string[], id: string): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (seen.some((s) => s.endsWith(id))) return true;
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

const checks: AttackChecks = {
  "a User who sees only assigned Contacts hears no change to a Contact they do not see, and hears their own": async ({ h, expect }) => {
    const owner = rest(h, OWNER);
    const hidden = await done(expect, owner, C.ContactCreate, { firstName: 'Hidden', email: `hidden.${randomUUID().slice(0, 8)}@example.com` }, 'a Contact Kim does not see');
    const mine = await done(expect, owner, C.ContactCreate, { firstName: 'Assigned', email: `assigned.${randomUUID().slice(0, 8)}@example.com`, ownerId: userId(h, 'Kim') }, 'a Contact assigned to Kim');
    await withRole(h, 'Kim', { rights: { contacts: ['view'] }, onlyAssigned: true }, async () => {
      let own = false;
      const seen = await heard(h, expect, 'Kim', async (got) => {
        await done(expect, owner, C.ContactUpdate, { id: hidden.id, city: 'Changed' }, 'the Owner changing the hidden Contact');
        await done(expect, owner, C.ContactUpdate, { id: mine.id, city: 'Changed' }, "the Owner changing Kim's Contact");
        own = await until(h, got, mine.id);
      });
      expect.ok(own, `Kim hears the change to her own Contact (heard ${JSON.stringify(seen).slice(0, 300)})`);
      expect.ok(!seen.some((s) => s.endsWith(hidden.id)), `and none naming the Contact she does not see (heard ${JSON.stringify(seen).slice(0, 300)})`);
    });
  },

  'a User who sees every Record hears every Contact change': async ({ h, expect }) => {
    const owner = rest(h, OWNER);
    const any = await done(expect, owner, C.ContactCreate, { firstName: 'Anyone', email: `anyone.${randomUUID().slice(0, 8)}@example.com` }, 'a Contact');
    let found = false;
    await heard(h, expect, 'Sam', async (got) => {
      await done(expect, owner, C.ContactUpdate, { id: any.id, city: 'Changed' }, 'the Owner changing it');
      found = await until(h, got, any.id);
    });
    expect.ok(found, 'Sam hears it');
  },

  "a User limited out of a pipeline hears no change to its Opportunities, and hears one in a pipeline they see": async ({ h, expect }) => {
    const limited = await pipeline(h, expect, 'Sales');
    await done(expect, rest(h, ADMIN), O.VisibilitySet, { id: limited.id, userIds: [userId(h, 'Sam')] }, 'limiting the pipeline to Sam');
    const open = await pipeline(h, expect, 'Sales');
    const [secret] = await deals(h, expect, limited, 'New', 1, () => ({ name: `Private deal ${randomUUID().slice(0, 6)}`, units: 900 }));
    const [seenBy] = await deals(h, expect, open, 'New', 1, () => ({ name: `Open deal ${randomUUID().slice(0, 6)}`, units: 100 }));
    if (!secret || !seenBy) throw new Error('the two deals were not made');
    const owner = rest(h, OWNER);
    let heardOpen = false;
    const seen = await heard(h, expect, 'Kim', async (got) => {
      await done(expect, owner, O.OpportunityUpdate, { id: secret.id, name: `Private deal renamed ${randomUUID().slice(0, 6)}` }, 'the Owner renaming the private deal');
      await done(expect, owner, O.OpportunityUpdate, { id: seenBy.id, name: `Open deal renamed ${randomUUID().slice(0, 6)}` }, 'the Owner renaming the open deal');
      heardOpen = await until(h, got, seenBy.id);
    });
    expect.ok(heardOpen, `Kim hears the change in the pipeline she sees (heard ${JSON.stringify(seen).slice(0, 300)})`);
    expect.ok(!seen.some((s) => s.endsWith(secret.id)), `and none naming the Opportunity of the pipeline she is limited out of (heard ${JSON.stringify(seen).slice(0, 300)})`);
  },
};

export default checks;
