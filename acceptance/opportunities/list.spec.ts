// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  C, HIDES_BUDGET_CRM, O, OWNER, R, call, cast, deals, done, mentions, many, northwind, opportunity, pipeline, refused, rest, stage, unknownField, userId, withRole,
} from '../_support/crm.ts';
import { budget, inPipeline } from './helpers.ts';

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.list.ac1': [...MADE, 'opportunities.status.set'],
  'opportunities.list.ac2': ['pipelines.create', 'companies.create', 'opportunities.create', 'companies.list', 'companies.delete'],
  'opportunities.list.ac3': [...MADE, 'records.followers.add'],
  'opportunities.list.ac4': ['custom-fields.list', 'custom-fields.create'],
  'opportunities.list.ac5': ['contacts.create', 'contacts.list'],
  'opportunities.list.ac6': MADE,
};

export default {
  'opportunities.list.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const open = (await deals(h, expect, p, 'Proposal', 4)).map((o) => o.id).sort();
    for (const o of await deals(h, expect, p, 'Proposal', 2)) await done(expect, rest(h, OWNER), O.StatusSet, { id: o.id, status: 'won' }, 'one of 2 won');
    const filter = {
      all: [
        { field: 'pipelineId', op: 'is' as const, value: p.id },
        { field: 'status', op: 'is' as const, value: 'open' },
        { field: 'stageId', op: 'is' as const, value: stage(p, 'Proposal') },
      ],
    };
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const page = await done(expect, d, O.OpportunityList, { filter, limit: 500 }, `filtering over ${d.surface}`);
      expect.equal(page.opportunities.map((o) => o.id).sort(), open, 'exactly the 4 show');
      expect.equal(page.count, 4, 'and the count says 4');
    }
  },
  'opportunities.list.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const n = await northwind(h, expect);
    const o = await opportunity(h, expect, p, 'New', { name: 'Northwind renewal', companyId: n.id });
    const found = await done(expect, rest(h, 'Sam'), C.SearchQuery, { q: 'Northwind' }, 'searching for Northwind');
    expect.ok(found.hits.some((hit) => hit.id === o.id), "'Northwind renewal' is among the results");
  },
  'opportunities.list.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const kim = userId(h, 'Kim');
    const owned = await deals(h, expect, p, 'New', 2, () => ({ ownerId: kim }));
    const [followed] = await deals(h, expect, p, 'New', 1);
    await done(expect, rest(h, OWNER), R.FollowersAdd, { recordId: followed?.id ?? '', userIds: [kim] }, 'Kim follows one');
    await deals(h, expect, p, 'New', 3);
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const page = await done(expect, rest(h, 'Kim'), O.OpportunityList, { filter: { field: 'pipelineId', op: 'is', value: p.id }, limit: 500 }, 'Kim opens the list');
      expect.equal(page.opportunities.map((o) => o.id).sort(), [...owned.map((o) => o.id), followed?.id].sort(), 'exactly those 3 show');
      expect.equal(page.count, 3, 'and the count says 3');
    });
  },
  'opportunities.list.ac4': async ({ h, expect }) => {
    const b = await budget(h, expect);
    await withRole(h, 'Kim', HIDES_BUDGET_CRM, async () => {
      const kim = rest(h, 'Kim');
      unknownField(expect, await call(kim, O.OpportunityList, { columns: [b.key] }), 'columns', 'no Budget column is offered');
      unknownField(expect, await call(kim, O.OpportunityList, { sort: [{ field: b.key, direction: 'desc' }] }), 'sort', 'sorting by Budget through REST');
    });
  },
  'opportunities.list.ac5': async ({ h, expect }) => {
    await many(h, expect, 2);
    const sam = rest(h, 'Sam');
    const contacts = await done(expect, sam, C.ContactList, { limit: 1 }, 'a page of the Contacts list');
    expect.ok(contacts.cursor !== null, 'the Contacts list has a next page');
    const outcome = await call(sam, O.OpportunityList, { limit: 1, cursor: contacts.cursor ?? '' });
    const message = refused(expect, outcome, 'invalid_input', 'the next page of Opportunities with a Contacts cursor', 'cursor');
    mentions(expect, message, ['cursor'], 'the error says the cursor is not valid for this list');
    expect.ok(!outcome.ok && outcome.status === 400, 'no server error');
  },
  'opportunities.list.ac6': async ({ h, expect }) => {
    const acme = await pipeline(h, expect, 'Sales');
    const [mine] = await deals(h, expect, acme, 'New', 1);
    const birch = await pipeline(h, expect, 'Sales', undefined, 'Birch');
    const z = await cast(h, expect, 'Zygmunt');
    const theirs = await opportunity(h, expect, birch, 'New', { contactId: z.id }, OWNER, 'Birch');
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await done(expect, rest(h, 'Admin of Harbor', 'Acme'), O.OpportunityList, { limit: 500, ...(cursor ? { cursor } : {}) }, "Acme's Opportunities list");
      seen.push(...page.opportunities.map((o) => o.id));
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    expect.ok(seen.includes(mine?.id ?? '') && !seen.includes(theirs.id), "only Acme's Opportunities show");
    expect.ok(!(await inPipeline(h, expect, birch, undefined, 'Admin of Harbor')).length, "and none of Birch's");
  },
} satisfies Bindings;
