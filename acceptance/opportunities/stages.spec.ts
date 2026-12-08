// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { O, OWNER, call, done, forbidden, loggedBy, loggedByAssistant, mentions, only, pipeline, poll, refused, rest, stage, undoLast, withRole } from '../_support/crm.ts';
import { W, enrolled, enrollmentsOf, trigger } from '../_support/workflows.ts';
import { listening, quiet } from '../workflows/helpers-triggers.ts';
import { adaWebsite, get, inPipeline } from './helpers.ts';
import { boardPage, card, column, showsIn } from './web.ts';

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.stage.move.ac3': [...MADE, 'opportunities.get'],
  'opportunities.stage.move.ac4': [...MADE, 'opportunities.get'],
  'opportunities.stage.move.ac5': [...MADE, 'opportunities.get'],
  'opportunities.stage.move.ac6': [...MADE, 'opportunities.get', 'activity-log.undo'],
  'opportunities.stage.move.ac8': [...MADE, 'opportunities.list'],
  'opportunities.stage.move.ac1': [...MADE, 'opportunities.get', 'opportunities.list'],
  'opportunities.stage.move.ac2': [...MADE, 'opportunities.get', 'opportunities.list'],
  'opportunities.stage.move.ac7': [...MADE, 'workflows.create', 'workflows.publish', 'workflows.enrollments.list'],
};

export default {
  'opportunities.stage.move.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const page = await boardPage(h, p);
    expect.ok(await showsIn(page, 'Ada website', 'New'), "'Ada website' shows in 'New' on the board");
    await card(page, 'Ada website', 'New').first().dragTo(column(page, 'Proposal'));
    expect.ok(await showsIn(page, 'Ada website', 'Proposal'), 'it shows in Proposal');
    await poll(async () => ((await get(expect, rest(h, OWNER), o.id)).stageId === stage(p, 'Proposal') ? true : null), 'the move to be saved', 10_000);
    const moved = await get(expect, rest(h, 'Sam'), o.id);
    const entered = moved.stageHistory.at(-1);
    expect.equal(entered?.stageId, stage(p, 'Proposal'), 'its timeline records the stage it entered');
    expect.ok(entered !== undefined && entered.enteredAt === moved.stageEnteredAt, `and when it entered, got ${JSON.stringify(moved.stageHistory)}`);
    await loggedBy(h, expect, o.id, 'Sam', 'the move');
  },
  'opportunities.stage.move.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const page = await boardPage(h, p);
    await card(page, 'Ada website', 'New').first().getByTestId('card-menu').focus();
    await page.keyboard.press('Enter');
    const proposal = page.getByRole('menuitem', { name: 'Proposal' });
    await proposal.waitFor({ state: 'visible', timeout: 5_000 });
    await proposal.focus();
    await page.keyboard.press('Enter');
    expect.ok(await showsIn(page, 'Ada website', 'Proposal'), 'it moves to Proposal');
    await poll(async () => ((await get(expect, rest(h, OWNER), o.id)).stageId === stage(p, 'Proposal') ? true : null), 'the move to be saved', 10_000);
    const announced = await page
      .locator('[aria-live]')
      .filter({ hasText: /proposal/i })
      .first()
      .waitFor({ state: 'attached', timeout: 3_000 })
      .then(() => true, () => false);
    expect.ok(announced, 'a screen reader announces the move (a live region names Proposal)');
  },
  'opportunities.stage.move.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const wf = await listening(h, expect, 'Quote follow-up', trigger(W.TRIGGERS.opportunityStage, { pipelineId: p.id, stageId: stage(p, 'Proposal') }));
    await done(expect, rest(h, 'Sam'), O.OpportunityMove, { id: o.id, stageId: stage(p, 'Proposal') }, "moving 'Ada website' to Proposal");
    await enrolled(h, expect, wf.id, o.id, 'the Opportunity enrolled');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, o.id)).length, 1, 'the Opportunity is enrolled once');
  },
  'opportunities.stage.move.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    await withRole(h, 'Kim', only('opportunities', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.OpportunityMove, { id: o.id, stageId: stage(p, 'Proposal') }), `over ${d.surface}`);
    });
    expect.equal((await get(expect, rest(h, OWNER), o.id)).stageId, stage(p, 'New'), "the card returns to 'New'");
  },
  'opportunities.stage.move.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const renewals = await pipeline(h, expect, 'Renewals');
    const o = await adaWebsite(h, expect, p, 'New');
    await done(expect, rest(h, 'Sam'), O.OpportunityMove, { id: o.id, pipelineId: renewals.id }, "moving it to 'Renewals' with no stage");
    const now = await get(expect, rest(h, OWNER), o.id);
    expect.equal([now.pipelineId, now.stageId], [renewals.id, renewals.stages[0]?.id], "it lands in the first stage of 'Renewals'");
  },
  'opportunities.stage.move.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const seen = (await get(expect, rest(h, 'Sam'), o.id, 'Sam opens the board')).version;
    await done(expect, rest(h, 'Kim'), O.OpportunityMove, { id: o.id, version: seen, stageId: stage(p, 'Negotiation') }, "Kim moves it to 'Negotiation'");
    const message = refused(expect, await call(rest(h, 'Sam'), O.OpportunityMove, { id: o.id, version: seen, stageId: stage(p, 'Proposal') }), 'invalid_input', 'Sam drags it from New to Proposal', 'version');
    mentions(expect, message, ['Negotiation'], 'the conflict says where it really is');
    expect.equal((await get(expect, rest(h, 'Sam'), o.id)).stageId, stage(p, 'Negotiation'), "the card shows it in 'Negotiation'");
  },
  'opportunities.stage.move.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const sam = rest(h, 'Sam');
    await done(expect, sam, O.OpportunityMove, { id: o.id, stageId: stage(p, 'Proposal') }, 'moving it to Proposal');
    await undoLast(h, expect, sam, o.id, 'undoing');
    expect.equal((await get(expect, sam, o.id)).stageId, stage(p, 'New'), "it is back in 'New'");
  },
  'opportunities.stage.move.ac8': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'New');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const moved = await done(expect, assistant.driver('mcp'), O.OpportunityMove, { id: o.id, stageId: stage(p, 'Proposal') }, 'the assistant moves it');
    expect.equal(moved.stageId, stage(p, 'Proposal'), 'it is in Proposal');
    expect.ok((await inPipeline(h, expect, p, stage(p, 'Proposal'), 'Kim')).includes(o.id), 'every board shows it in Proposal');
    await loggedByAssistant(h, expect, o.id, assistant.grant.id, 'Sam', 'the move');
  },
} satisfies Bindings;
