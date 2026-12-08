// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, LEE, NO_CREATE, SMS_TOOLS, USER, W, addTag, call, done, draft, email, forbidden, get, key, manual, mentions, refused, rest, sms, smsFrom, tagger,
  tagsOf, unchanged, versions, wait, withRole, withoutIds, type Step,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.copy.ac1': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.copy.ac2': ['workflows.create', 'workflows.list'],
  'workflows.copy.ac3': ['workflows.create', 'workflows.delete', 'workflows.list'],
  'workflows.copy.ac4': ['workflows.create', 'workflows.publish', ...SMS_TOOLS],
  'workflows.copy.ac5': ['workflows.create', 'workflows.list'],
  'workflows.copy.ac6': ['workflows.create', 'workflows.get'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.copy.ac1': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const copy = await done(expect, rest(h, USER), W.Copy, { id: workflow.id }, 'duplicating it');
    expect.equal({ name: copy.name, status: copy.status, live: copy.liveVersion }, { name: 'Welcome series (copy)', status: 'draft', live: null }, "the draft 'Welcome series (copy)'");
    expect.equal(tagsOf(copy.draft), ['v1', 'v2', 'v3'], "it holds version 3's steps");
    await unchanged(h, expect, workflow, 'the original is unchanged');
  },
  'workflows.copy.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const copies = async () => (await done(expect, rest(h, USER), W.WorkflowList, { q: 'Welcome series', limit: 50 }, 'the list')).workflows.filter((w) => w.name.startsWith('Welcome series')).length;
    const before = await copies();
    await withRole(h, USER, NO_CREATE, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.Copy, { id: made.id }), `duplicating it over ${d.surface}`);
    });
    expect.equal(await copies(), before, 'nothing is created');
  },
  'workflows.copy.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Old promo', manual([addTag('promo')]));
    await done(expect, rest(h, USER), W.WorkflowDelete, { id: made.id }, "deleting 'Old promo'");
    const message = refused(expect, await call(rest(h, USER), W.Copy, { id: made.id }), 'invalid_input', 'duplicating it from the trash', 'id');
    mentions(expect, message, ['trash', 'restore'], 'it must be restored first');
    const list = await done(expect, rest(h, USER), W.WorkflowList, { q: 'Old promo (copy)', limit: 50 }, 'the list');
    expect.equal(list.workflows.length, 0, 'nothing is created');
  },
  'workflows.copy.ac4': async ({ h, expect }) => {
    const birch = { who: BIRCH_ADMIN, subAccount: 'Birch' };
    const nurture = await tagger(h, expect, 'Nurture', 'nurtured', birch);
    const text = await smsFrom(h, expect, 'Welcome to Birch', key('sms'), 'Birch main number');
    const add: Step = { id: key('add'), kind: 'workflow', action: 'add', workflowIds: [nurture.id] };
    const source = await draft(h, expect, 'Birch onboarding', manual([text, add]), birch);
    const copy = await done(expect, rest(h, LEE, null), W.Copy, { id: source.id, toSubAccountId: h.world.subAccount('Cedar').id }, 'Lee copies it into Cedar');
    expect.equal(copy.status, 'draft', 'Cedar gets a draft');
    const open = copy.bindings.filter((b) => b.value === null).map((b) => b.kind);
    expect.ok(open.includes('channel-account') && open.includes('workflow'), `it asks for a sender number and a target workflow, got ${JSON.stringify(copy.bindings)}`);
    expect.refused(await call(rest(h, LEE, 'Cedar'), W.WorkflowPublish, { id: copy.id }), 'invalid_input', 'publishing before they are chosen');
  },
  'workflows.copy.ac5': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const birchId = h.world.subAccount('Birch').id;
    const outcome = await call(rest(h, USER), W.Copy, { id: made.id, toSubAccountId: birchId });
    const nowhere = await call(rest(h, USER), W.Copy, { id: made.id, toSubAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' });
    expect.refused(outcome, 'not_found', 'Sam copies it into Birch');
    expect.refused(nowhere, 'not_found', 'a Sub-account that does not exist');
    if (!outcome.ok && !nowhere.ok) expect.equal(outcome.error.message, nowhere.error.message, 'refused exactly as for a Sub-account that does not exist');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), W.WorkflowList, { q: 'Welcome series', limit: 50 }, "Birch's list");
    expect.equal(birch.workflows.length, 0, 'nothing is created in Birch');
  },
  'workflows.copy.ac6': async ({ h, expect }) => {
    const three: Step[] = [sms('Welcome!'), wait(2, 'days'), email('Next steps', 'Here is what to do next')];
    const welcome = await draft(h, expect, 'Welcome series', manual(three));
    const first = addTag('quoted', key('q'));
    const quote = await draft(h, expect, 'Quote follow-up', manual([first, addTag('followed')]));
    const after = await done(expect, rest(h, USER), W.StepsCopy, { fromId: welcome.id, stepIds: three.map((s) => s.id), toId: quote.id, afterStepId: first.id }, 'copying the three steps');
    const byId = new Map(after.draft.steps.map((s) => [s.id, s]));
    const copied = [];
    let at = byId.get(first.id)?.next ?? null;
    for (let i = 0; i < 3 && at; i++) {
      const step = byId.get(at);
      if (!step) break;
      copied.push(step);
      at = step.next ?? null;
    }
    expect.equal(withoutIds(copied), withoutIds((await get(h, expect, welcome.id)).draft.steps), 'the three steps appear after the step they chose, with their settings');
  },
} satisfies Bindings;
