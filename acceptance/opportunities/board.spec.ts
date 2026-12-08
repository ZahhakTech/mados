// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  ADMIN, HIDES_BUDGET_CRM, loadIn, O, board, call, deals, done, micros, pipeline, refused, rest, stage, userId, withRole,
} from '../_support/crm.ts';
import { adaWebsite, budget } from './helpers.ts';
import { boardPage, showsIn } from './web.ts';

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.board.ac1': MADE,
  'opportunities.board.ac2': ['pipelines.create', 'custom-fields.list', 'custom-fields.create'],
  'opportunities.board.ac3': MADE,
  'opportunities.board.ac4': ['custom-fields.list', 'custom-fields.create'],
  'opportunities.board.ac7': ['pipelines.create', 'pipelines.delete', 'pipelines.list'],
  'opportunities.board.ac5': [...MADE, 'opportunities.list', 'opportunities.move'],
};

export const pending: BindingFile['pending'] = {
  'opportunities.board.ac6': loadIn('board.test.ts'),
};

export default {
  'opportunities.board.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const sams = await boardPage(h, p, 'Sam');
    await boardPage(h, p, 'Kim');
    expect.ok(await showsIn(sams, 'Ada website', 'New'), "Sam's board shows the card in 'New'");
    await done(expect, rest(h, 'Kim'), O.OpportunityMove, { id: o.id, stageId: stage(p, 'Proposal') }, 'Kim moves the card to Proposal');
    expect.ok(await showsIn(sams, 'Ada website', 'Proposal', 1_500), "Sam's board shows the move within a second, without a reload");
  },
  'opportunities.board.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await deals(h, expect, p, 'New', 3, () => ({ units: 1000 }));
    await deals(h, expect, p, 'Proposal', 1, () => ({ units: 5000 }));
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const page = await done(expect, d, O.OpportunityList, { pipelineId: p.id, limit: 1 }, `the Sales board over ${d.surface}`);
      const of = (name: string) => page.stages?.find((s) => s.stageId === stage(p, name));
      expect.equal([of('New')?.count, of('New')?.total.amountMicros], [3, micros(3000)], "'New' shows 3 and 3,000");
      expect.equal([of('Proposal')?.count, of('Proposal')?.total.amountMicros], [1, micros(5000)], 'Proposal shows 1 and 5,000');
    }
  },
  'opportunities.board.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const b = await budget(h, expect);
    const sam = rest(h, 'Sam');
    const before = (await done(expect, sam, O.OpportunityList, { pipelineId: p.id, limit: 1 }, "Sam's board")).cardFields ?? [];
    const kimBefore = (await done(expect, rest(h, 'Kim'), O.OpportunityList, { pipelineId: p.id, limit: 1 }, "Kim's board")).cardFields ?? [];
    const chosen = [b.key, 'ownerId'];
    const set = await done(expect, sam, O.CardsSet, { fields: chosen }, 'Sam shows Budget and the owner on cards');
    try {
      expect.equal(set.fields, chosen, 'the card fields are saved');
      expect.equal((await done(expect, sam, O.OpportunityList, { pipelineId: p.id, limit: 1 }, "Sam's board")).cardFields, chosen, 'every card of his shows them');
      expect.equal((await done(expect, rest(h, 'Kim'), O.OpportunityList, { pipelineId: p.id, limit: 1 }, "Kim's board")).cardFields ?? [], kimBefore, 'for that User only');
    } finally {
      if (JSON.stringify(before) !== JSON.stringify(chosen)) await done(expect, sam, O.CardsSet, { fields: before }, "Sam's cards as before, for later steps");
    }
  },
  'opportunities.board.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const kim = userId(h, 'Kim');
    await deals(h, expect, p, 'New', 3, (i) => ({ units: 1000, ...(i === 0 ? { ownerId: kim } : {}) }));
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const column = (await board(h, expect, p, 'Kim')).get(stage(p, 'New'));
      expect.equal([column?.count, column?.total], [1, micros(1000)], "'New' shows 1 card, and its count and total cover only that one");
    });
  },
  'opportunities.board.ac4': async ({ h, expect }) => {
    const b = await budget(h, expect);
    await withRole(h, 'Kim', HIDES_BUDGET_CRM, async () => {
      const kim = rest(h, 'Kim');
      refused(expect, await call(kim, O.CardsSet, { fields: [b.key] }), 'invalid_input', 'choosing Budget for cards', 'fields');
      const offered = await done(expect, kim, O.CardsSet, { fields: ['ownerId', 'value'] }, 'choosing card fields');
      expect.ok(!offered.offered.includes(b.key), 'Budget is not offered');
    });
  },
  'opportunities.board.ac7': async ({ h, expect }) => {
    const gone = await pipeline(h, expect, 'Sales');
    const kept = await pipeline(h, expect, 'Renewals');
    await done(expect, rest(h, ADMIN), O.PipelineDelete, { id: gone.id }, "deleting 'Sales'");
    const outcome = await call(rest(h, 'Sam'), O.OpportunityList, { pipelineId: gone.id });
    expect.refused(outcome, 'not_found', 'opening its board link');
    expect.ok(!outcome.ok && outcome.status === 404, 'a not-found answer, never a server error');
    const remaining = (await done(expect, rest(h, 'Sam'), O.PipelineList, {}, 'the remaining pipelines')).pipelines.map((x) => x.id);
    expect.ok(remaining.includes(kept.id) && !remaining.includes(gone.id), 'the remaining pipelines are offered instead');
  },
} satisfies Bindings;
