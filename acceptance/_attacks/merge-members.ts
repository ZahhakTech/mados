// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import * as C from '../contracts/contacts.ts';
import { member } from '../_support/memberships.ts';
import { call, done, ident, refused, rest } from '../_support/steps.ts';

const checks: AttackChecks = {
  'merging two Members is refused at apply too, naming the portal, and nothing merges': async ({ h, expect }) => {
    const keep = await member(h, expect, 'Ada Lovelace');
    const merge = await member(h, expect, 'Ada L.', { extra: { email: ident(h, 'ada.l@example.com') } });
    const sam = rest(h, 'Sam');
    const preview = await done(expect, sam, C.MergePreview, { keepId: keep.contact.id, mergeId: merge.contact.id }, 'previewing the merge of two Members');
    expect.ok(preview.blockers.length > 0, `the preview shows a blocker: ${JSON.stringify(preview.blockers)}`);
    const message = refused(expect, await call(sam, C.MergeApply, { previewId: preview.id }), 'invalid_input', 'applying the merge of two Members', 'previewId');
    expect.ok(/portal/i.test(message), `the refusal names the portal: '${message}'`);
    for (const [who, id] of [['Ada', keep.contact.id], ['Ada L.', merge.contact.id]] as const) {
      expect.ok((await call(sam, C.ContactGet, { id })).ok, `${who} is still there: nothing merged`);
    }
  },

  'a Member and a Contact who is no Member merge as before': async ({ h, expect }) => {
    const keep = await member(h, expect, 'Bob');
    const sam = rest(h, 'Sam');
    const other = await done(expect, sam, C.ContactCreate, { firstName: 'Robert', lastName: 'Member', email: ident(h, `robert.${Date.now().toString(36)}@example.com`) }, 'a Contact who is no Member');
    const preview = await done(expect, sam, C.MergePreview, { keepId: keep.contact.id, mergeId: other.id }, 'previewing the merge');
    expect.equal(preview.blockers, [], 'nothing blocks it');
    const merged = await done(expect, sam, C.MergeApply, { previewId: preview.id }, 'applying it');
    expect.equal(merged.id, keep.contact.id, 'the Member is kept');
    const gone = await call(sam, C.ContactGet, { id: other.id });
    expect.ok(!gone.ok && gone.error.code === 'not_found', 'and the other Contact is merged into him');
  },
};

export default checks;
