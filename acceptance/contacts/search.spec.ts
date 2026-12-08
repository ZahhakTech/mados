// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, C, ada, bob, call, contactRights, done, field, mentions, refused, rest, userId, withRole, ident, typedPhone } from '../_support/steps.ts';

async function hits(h: Harness, expect: Expect, who: string, q: string, subAccount = 'Acme'): Promise<string[]> {
  return (await done(expect, rest(h, who, subAccount), C.SearchQuery, { q }, `${who} searches '${q}'`)).hits.map((x) => x.id);
}

export const uses: BindingFile['uses'] = {
  'contacts.search.ac3': ['custom-fields.list', 'custom-fields.create'],
  'contacts.search.ac4': ['contacts.delete'],
};

export default {
  'contacts.search.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      for (const q of ['ada lovlace', typedPhone(ident(h, '+12025550143'), 'dashed')]) {
        const found = (await done(expect, d, C.SearchQuery, { q }, `searching '${q}' over ${d.surface}`)).hits;
        expect.equal(found[0]?.id, a.id, `Ada is the first hit for '${q}'`);
      }
    }
  },
  'contacts.search.ac2': async ({ h, expect }) => {
    await bob(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const outcome = await call(rest(h, 'Kim'), C.SearchQuery, { q: ident(h, 'bob@example.com') });
      const result = expect.done<{ hits: unknown[] }>(outcome, "searching Bob's email");
      expect.equal(result, { hits: [] }, 'no hits, and no count that hints Bob exists');
    });
  },
  'contacts.search.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Internal code');
    const a = await ada(h, expect, { fields: { 'internal-code': 'zebra42' } });
    await withRole(h, 'Kim', { rights: contactRights(), hiddenFields: ['internal-code'] }, async () => {
      expect.equal(await hits(h, expect, 'Kim', 'zebra42'), [], "no hits for a User whose Role hides Internal code");
    });
    expect.ok((await hits(h, expect, ADMIN, 'zebra42')).includes(a.id), 'while an Admin searching the same finds Ada');
  },
  'contacts.search.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactDelete, { id: a.id }, 'deleting Ada');
    expect.ok(!(await hits(h, expect, 'Sam', 'Ada')).includes(a.id), 'Ada is not among the hits');
  },
  'contacts.search.ac5': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, 'Sam'), C.SearchQuery, { q: '' }), 'invalid_input', 'an empty query through REST', 'q');
    mentions(expect, message, ['search for'], 'the error says a query is needed');
  },
  'contacts.search.ac6': async ({ h, expect }) => {
    await ada(h, expect);
    expect.equal(await hits(h, expect, BIRCH_ADMIN, ident(h, 'ada@example.com'), 'Birch'), [], 'the Admin of Birch gets no hits');
  },
} satisfies Bindings;
