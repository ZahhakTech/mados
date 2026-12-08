// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as C from '../contracts/contacts.ts';
import { member } from '../_support/memberships.ts';
import { call, ident, refused, rest } from '../_support/steps.ts';

const checks: AttackChecks = {
  'two Members are refused by keepId and mergeId on mergeId, naming the portal, and both stay': async ({ h, expect }) => {
    const keep = await member(h, expect, 'Ada Lovelace');
    const merge = await member(h, expect, 'Ada L.', { extra: { email: ident(h, 'ada.l@example.com') } });
    const sam = rest(h, 'Sam');
    const message = refused(expect, await call(sam, C.MergeApply, { keepId: keep.contact.id, mergeId: merge.contact.id }), 'invalid_input', 'merging two Members at once', 'mergeId');
    expect.ok(/portal/i.test(message), `the refusal names the portal: '${message}'`);
    for (const [who, id] of [['Ada', keep.contact.id], ['Ada L.', merge.contact.id]] as const) {
      expect.ok((await call(sam, C.ContactGet, { id })).ok, `${who} is still there: nothing merged`);
    }
    return { keepId: keep.contact.id, mergeId: merge.contact.id };
  },
};

export default checks;
