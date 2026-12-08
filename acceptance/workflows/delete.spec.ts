// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { attentionMentions } from '../_support/money.ts';
import {
  ADMIN, USER, W, ada, addTag, call, done, draft, enrollment, forbidden, get, key, lacking, loggedBy, loggedByAssistant, manual, many, mentions, publish, refused, rest, run,
  skipped, tagger, versions, wait, withRole, type Step,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.delete.ac1': ['workflows.create', 'workflows.list'],
  'workflows.delete.ac2': ['workflows.create', 'workflows.get'],
  'workflows.delete.ac3': ['workflows.create'],
  'workflows.delete.ac4': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'contacts.import.start', 'contacts.import.get'],
  'workflows.delete.ac5': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get', 'workflows.versions.list'],
  'workflows.delete.ac6': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'records.tags.add', 'needs-attention.list'],
  'workflows.delete.ac7': ['workflows.create'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.delete.ac1': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Old promo', manual([addTag('promo')]));
    const deleted = await done(expect, rest(h, USER), W.WorkflowDelete, { id: made.id }, "deleting 'Old promo'");
    expect.ok(deleted.deletedAt !== null, 'it has a deletion date');
    const live = await done(expect, rest(h, USER), W.WorkflowList, { q: 'Old promo', limit: 200 }, 'the list');
    expect.ok(!live.workflows.some((w) => w.id === made.id), 'it leaves the list');
    const trash = await done(expect, rest(h, USER), W.WorkflowList, { q: 'Old promo', trash: true, limit: 200 }, 'the trash');
    expect.ok(trash.workflows.some((w) => w.id === made.id && w.deletedAt !== null), 'it shows in the trash with its deletion date');
    await loggedBy(h, expect, made.id, USER, 'the delete');
  },
  'workflows.delete.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Old promo', manual([addTag('promo')]));
    await withRole(h, USER, lacking('workflows', ['delete']), async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.WorkflowDelete, { id: made.id }), `deleting over ${d.surface}`);
    });
    expect.equal((await get(h, expect, made.id)).deletedAt, null, 'it stays');
  },
  'workflows.delete.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Old promo', manual([addTag('promo')]));
    await done(expect, rest(h, USER), W.WorkflowDelete, { id: made.id }, 'deleting it');
    await done(expect, rest(h, USER), W.WorkflowDelete, { id: made.id }, 'deleting it again');
  },
  'workflows.delete.ac4': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([wait(1, 'hours'), addTag('nurtured')]));
    await publish(h, expect, made.id);
    const ids = await many(h, expect, 40);
    const out = await done(expect, rest(h, USER), W.Enrol, { workflowId: made.id, recordIds: ids }, 'enrolling 40 Contacts');
    expect.equal(out.enrollments.length, 40, '40 active Enrollments');
    const message = refused(expect, await call(rest(h, USER), W.WorkflowDelete, { id: made.id }), 'invalid_input', 'deleting it unconfirmed', 'confirm');
    mentions(expect, message, ['40'], 'the confirmation names the 40');
    await done(expect, rest(h, USER), W.WorkflowDelete, { id: made.id, confirm: true }, 'confirming the delete');
    for (const e of out.enrollments) {
      const now = await enrollment(h, expect, e.id);
      expect.equal(now.status, 'ended', 'the Enrollment ends');
      expect.ok((now.endReason ?? '').includes('workflow deleted'), `with the reason 'workflow deleted', got ${now.endReason}`);
      expect.ok(!now.log.some((l) => l.stepId !== null && l.outcome === 'done'), 'no further step runs');
    }
  },
  'workflows.delete.ac5': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Old promo', 3);
    await done(expect, rest(h, USER), W.WorkflowDelete, { id: workflow.id }, "deleting 'Old promo'");
    const back = await done(expect, rest(h, USER), W.WorkflowRestore, { id: workflow.id }, 'restoring it');
    expect.equal({ status: back.status, deleted: back.deletedAt }, { status: 'draft', deleted: null }, 'it is back as a draft');
    const list = await done(expect, rest(h, USER), W.VersionList, { workflowId: workflow.id }, 'its history');
    expect.equal(list.versions.map((v) => v.number).sort(), [1, 2, 3], 'with versions 1 to 3 in its history');
  },
  'workflows.delete.ac6': async ({ h, expect }) => {
    const welcome = await tagger(h, expect, 'Welcome series', 'welcomed');
    const add: Step = { id: key('add'), kind: 'workflow', action: 'add', workflowIds: [welcome.id] };
    const nurture = await draft(h, expect, 'Nurture', manual([add]));
    await publish(h, expect, nurture.id);
    await done(expect, rest(h, USER), W.WorkflowDelete, { id: welcome.id }, "deleting 'Welcome series'");
    const a = await ada(h, expect);
    const e = await run(h, expect, nurture.id, a.id);
    skipped(expect, e, add.id, ['deleted'], "the step in 'Nurture'");
    await attentionMentions(expect, h, ADMIN, ['Nurture'], 'Needs attention names that step', 'Acme');
  },
  'workflows.delete.ac7': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Old promo', manual([addTag('promo')]));
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const deleted = await done(expect, assistant.driver('mcp'), W.WorkflowDelete, { id: made.id }, 'the assistant deletes it');
    expect.ok(deleted.deletedAt !== null, 'it goes to the trash without approval');
    await loggedByAssistant(h, expect, made.id, assistant.grant.id, USER, 'the delete');
  },
} satisfies Bindings;
