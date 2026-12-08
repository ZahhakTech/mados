// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { O, opportunity, pipeline, stage } from '../_support/crm.ts';
import { ACCOUNT_TOOLS, asWritten, channelAccount, freshPhone } from '../_support/messaging.ts';
import { ADMIN, USER, W, ada, clock, done, enrolled, enrollmentsOf, key, passTo, rest, settle, sms, trigger } from '../_support/workflows.ts';
import { listening, publishRefusedAfter, quiet, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.opportunity.ac1': [...LISTEN, ...ACCOUNT_TOOLS, 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.move', 'conversations.send'],
  'workflows.trigger.opportunity.ac2': ['workflows.create', 'workflows.get', 'pipelines.create'],
  'workflows.trigger.opportunity.ac3': ['workflows.create', 'workflows.get', 'workflows.publish', 'pipelines.create', 'pipelines.delete'],
  'workflows.trigger.opportunity.ac5': [...LISTEN, 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.status.set'],
  'workflows.trigger.opportunity.ac4': [...LISTEN, 'contacts.create', 'pipelines.create', 'opportunities.create'],
};

export default {
  'workflows.trigger.opportunity.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const wf = await listening(h, expect, 'Stalled', trigger(T.opportunityStale, { pipelineId: p.id, stageId: stage(p, 'Proposal'), days: 7 }));
    const a = await ada(h, expect);
    const from = clock(h);
    const deal = await opportunity(h, expect, p, 'Proposal', { contactId: a.id });
    const day = 86_400_000;
    await passTo(h, from + 7 * day - 60_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, deal.id)).length, 0, 'not enrolled before day 7');
    await passTo(h, from + 7 * day + 60_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, deal.id)).length, 1, 'enrolled on day 7');
    await passTo(h, from + 9 * day);
    expect.equal((await enrollmentsOf(h, expect, wf.id, deal.id)).length, 1, 'once, though it sits there 9 days');
  },

  'workflows.trigger.opportunity.ac1': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const p = await pipeline(h, expect, 'Sales');
    const text = `Your proposal is on its way ${key('p')}`;
    const wf = await listening(h, expect, 'Proposal sent', trigger(T.opportunityStage, { pipelineId: p.id, stageId: stage(p, 'Proposal') }), [sms(text, main.id)]);
    const phone = freshPhone();
    const a = await ada(h, expect, { phone });
    const deal = await opportunity(h, expect, p, 'New', { contactId: a.id });
    const mark = h.fakes.sms.sent.length;
    await done(expect, rest(h, USER), O.OpportunityMove, { id: deal.id, stageId: stage(p, 'Proposal') }, "Ada's Opportunity moves to Proposal");
    const started = await enrolled(h, expect, wf.id, deal.id, 'the Opportunity enrolled');
    expect.equal(started.record?.kind, 'opportunity', 'the Opportunity is the enrolled Record');
    await settle(h, expect, started.id, (e) => e.status !== 'active', 'its Enrollment to finish');
    const toAda = h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone);
    expect.equal(toAda.length, 1, 'Ada gets the SMS');
    expect.equal(asWritten(toAda[0]?.body ?? '', { first: true }), text, 'with the step\'s text');
  },

  'workflows.trigger.opportunity.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await viewOnlyAddsTrigger(h, expect, 'Proposal sent', trigger(T.opportunityStage, { pipelineId: p.id, stageId: stage(p, 'Proposal') }));
  },

  'workflows.trigger.opportunity.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await publishRefusedAfter(h, expect, 'Proposal sent', trigger(T.opportunityStage, { pipelineId: p.id, stageId: stage(p, 'Proposal') }), async () => {
      await done(expect, rest(h, ADMIN), O.PipelineDelete, { id: p.id }, 'deleting the pipeline');
    });
  },

  'workflows.trigger.opportunity.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const wf = await listening(h, expect, 'Won', trigger(T.opportunityStatus, { pipelineId: p.id, status: 'won' }));
    const a = await ada(h, expect);
    const deal = await opportunity(h, expect, p, 'New', { contactId: a.id });
    await done(expect, rest(h, USER), O.StatusSet, { id: deal.id, status: 'won' }, 'the Opportunity is won');
    await done(expect, rest(h, USER), O.StatusSet, { id: deal.id, status: 'open' }, 'and straight back to open');
    await enrolled(h, expect, wf.id, deal.id, 'the Opportunity enrolled');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, deal.id)).length, 1, 'it is enrolled once');
  },
} satisfies Bindings;
