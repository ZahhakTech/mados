// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { usd } from '../_support/money.ts';
import { RUN_TOOLS, key, live, manual, run, skipped, stepLog, type Step } from '../_support/workflows.ts';
import { AFFILIATE_TOOLS, affiliate, commissionsWhen, person, program, referred } from '../marketing/affiliates-support.ts';
import * as M from '../contracts/marketing.ts';
import { done, entries, rest } from '../_support/steps.ts';
import { byWorkflow, lostRight, noneByWorkflow } from './helpers-actions-a.ts';

const TOOLS = [...RUN_TOOLS, ...AFFILIATE_TOOLS, 'affiliates.list'];

const step = (action: 'add' | 'record-sale', campaignId: string, extra: Partial<Step> = {}): Step => ({ id: key('affiliate'), kind: 'affiliate', action, campaignId, ...extra }) as Step;

async function affiliatesOf(expect: Parameters<typeof done>[0], h: Parameters<typeof rest>[0], contactId: string, programId: string) {
  return (await done(expect, rest(h, 'Sam'), M.AffiliateList, { contactId, programId }, 'listing her affiliate records')).affiliates;
}

export const uses: BindingFile['uses'] = {
  'workflows.action.affiliate.ac1': TOOLS,
  'workflows.action.affiliate.ac2': TOOLS,
  'workflows.action.affiliate.ac3': [...TOOLS, 'affiliate-programs.delete'],
  'workflows.action.affiliate.ac4': TOOLS,
  'workflows.action.affiliate.ac5': [...TOOLS, 'affiliates.referrals.record', 'affiliates.commissions.list'],
};

export default {
  'workflows.action.affiliate.ac1': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20, { name: `Partners ${key('p')}` });
    const s = step('add', partners.id);
    const wf = await live(h, expect, `Partner sign-up ${key('w')}`, manual([s]));
    const ada = await person(h, expect, 'Ada');
    const e = await run(h, expect, wf.id, ada.id);
    expect.equal(stepLog(expect, e, s.id, 'Ada reaching the step').outcome, 'done', 'the step runs');
    const mine = await affiliatesOf(expect, h, ada.id, partners.id);
    expect.equal(mine.length, 1, "Ada is an affiliate in 'Partners'");
    await byWorkflow(h, expect, mine[0]?.id ?? '', wf.id, null, 'adding Ada');
  },

  'workflows.action.affiliate.ac2': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20, { name: `Partners ${key('p')}` });
    const ada = await person(h, expect, 'Ada');
    const s = step('add', partners.id);
    const e = await lostRight(h, expect, { name: `Partner sign-up ${key('w')}`, definition: manual([s]), recordId: ada.id, module: 'marketing', action: 'edit', stepId: s.id });
    expect.equal(e.status, 'finished', 'the Enrollment goes on');
    expect.equal((await affiliatesOf(expect, h, ada.id, partners.id)).length, 0, 'nothing changes');
  },

  'workflows.action.affiliate.ac3': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20, { name: `Partners ${key('p')}` });
    const s = step('add', partners.id);
    const wf = await live(h, expect, `Partner sign-up ${key('w')}`, manual([s]));
    await done(expect, rest(h, 'Acme Admin'), M.AffiliateProgramDelete, { id: partners.id }, "deleting 'Partners'");
    const ada = await person(h, expect, 'Ada');
    const e = await run(h, expect, wf.id, ada.id);
    skipped(expect, e, s.id, [], "'Partners' is gone");
    expect.equal(e.status, 'finished', 'the Enrollment goes on');
  },

  'workflows.action.affiliate.ac4': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20, { name: `Partners ${key('p')}` });
    const { affiliate: already, contact: ada } = await affiliate(h, expect, partners.id, 'Ada');
    const s = step('add', partners.id);
    const wf = await live(h, expect, `Partner sign-up ${key('w')}`, manual([s]));
    const before = (await entries(h, already.id)).length;
    await run(h, expect, wf.id, ada.id);
    expect.equal((await affiliatesOf(expect, h, ada.id, partners.id)).map((a) => a.id), [already.id], 'nothing changes');
    expect.equal((await entries(h, already.id)).length, before, 'and nothing new is logged');
    await noneByWorkflow(h, expect, already.id, wf.id, 'Ada already in Partners');
  },

  'workflows.action.affiliate.ac5': async ({ h, expect }) => {
    const { program: partners } = await program(h, expect, 20, { name: `Partners ${key('p')}` });
    const { affiliate: ada } = await affiliate(h, expect, partners.id, 'Ada');
    const bob = await person(h, expect, 'Bob');
    await referred(h, expect, ada, bob.id);
    const s = step('record-sale', partners.id, { amount: usd(100) } as Partial<Step>);
    const wf = await live(h, expect, `Sale ${key('w')}`, manual([s]));
    const e = await run(h, expect, wf.id, bob.id);
    expect.equal(stepLog(expect, e, s.id, 'Bob reaching the step').outcome, 'done', 'the step runs');
    const [c] = await commissionsWhen(h, expect, ada.id, (x) => x.length === 1, "Ada's commission");
    expect.equal([c?.amount.amountMicros, c?.commission.amountMicros, c?.programId], [usd(100).amountMicros, usd(20).amountMicros, partners.id], "the sale and Ada's commission show in 'Partners'");
  },
} satisfies Bindings;

