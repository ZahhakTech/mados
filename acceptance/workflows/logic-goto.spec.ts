// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { attentionMentions } from '../_support/money.ts';
import { ADMIN, RUN_TOOLS, USER, W, bob, done, draft, key, live, manual, rest, run, settle, enrol, stepLog } from '../_support/workflows.ts';
import { refusedPublish, tagsOf, viewOnlyAdds } from './helpers-logic.ts';

export const uses: BindingFile['uses'] = {
  'workflows.logic.goto.ac1': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'workflows.logic.goto.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.goto.ac3': ['workflows.create', 'workflows.get', 'workflows.publish'],
  'workflows.logic.goto.ac4': ['workflows.create', 'workflows.get', 'workflows.publish'],
  'workflows.logic.goto.ac5': [...RUN_TOOLS, 'contacts.create', 'needs-attention.list'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.goto.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const check = key('if');
    const offer = key('offer');
    const jump = key('goto');
    const wf = await live(
      h,
      expect,
      'Offer path',
      manual([
        { id: check, kind: 'if-else', branches: [{ id: 'yes', name: 'yes', condition: { field: 'tags', op: 'is', value: 'vip' }, next: offer }, { id: 'no', name: 'no', next: jump }] },
        { id: offer, kind: 'tags', name: 'Send offer', action: 'add', tags: ['offered'], next: null },
        { id: jump, kind: 'goto', target: offer },
      ]),
    );
    const e = await run(h, expect, wf.id, b.id);
    expect.equal(stepLog(expect, e, check, 'the branch').branch, 'no', 'Bob takes the no branch');
    expect.equal(stepLog(expect, e, offer, "the 'Send offer' step").outcome, 'done', "Bob goes on from 'Send offer'");
    expect.ok((await tagsOf(h, expect, b.id)).includes('offered'), "'Send offer' ran for Bob");
  },

  'workflows.logic.goto.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Welcome series', { id: key('goto'), kind: 'goto', target: 'anywhere' });
  },

  'workflows.logic.goto.ac3': async ({ h, expect }) => {
    const first = key('fmt');
    const jump = key('goto');
    const wf = await draft(
      h,
      expect,
      'Loop back',
      manual([{ id: first, kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper', next: jump }, { id: jump, kind: 'goto', target: first }]),
    );
    await refusedPublish(h, expect, wf, jump, 'a jump back with no wait', ['loop']);
  },

  'workflows.logic.goto.ac4': async ({ h, expect }) => {
    const target = key('fmt');
    const jump = key('goto');
    const wf = await draft(
      h,
      expect,
      'Broken jump',
      manual([{ id: jump, kind: 'goto', target }, { id: target, kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper', next: null }]),
    );
    await done(expect, rest(h, USER), W.WorkflowUpdate, { id: wf.id, patch: { removeSteps: [target] } }, 'deleting the step the go-to points at');
    await refusedPublish(h, expect, wf, jump, 'a go-to pointing at a deleted step');
  },

  'workflows.logic.goto.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const first = key('fmt');
    const past = key('wait');
    const jump = key('goto');
    const name = `Runaway ${key('n')}`;
    const wf = await live(
      h,
      expect,
      name,
      manual([
        { id: first, kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'upper', next: past },
        { id: past, kind: 'wait', until: { at: '2026-01-01T00:00:00Z' }, next: jump },
        { id: jump, kind: 'goto', target: first },
      ]),
    );
    const started = await enrol(h, expect, wf.id, b.id);
    await h.engine?.settle().catch(() => undefined);
    const e = await settle(h, expect, started.id, (x) => x.status === 'ended' || x.waitingOn?.kind === 'problem', 'the Enrollment stopping', USER, 180_000);
    const reason = `${e.endReason ?? ''} ${e.waitingOn?.reason ?? ''}`;
    expect.ok(reason.includes('500'), `it stops after 500 steps without waiting, with that reason, got ${reason}`);
    await attentionMentions(expect, h, ADMIN, [name], 'Needs attention names the workflow', 'Acme');
  },
} satisfies Bindings;
