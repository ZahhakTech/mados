// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN,
  C,
  CAST_TOOLS,
  OWNER,
  RUN_TOOLS,
  W,
  cast,
  done,
  enrol,
  getContact,
  key,
  logOf,
  live,
  loggedByWorkflow,
  manual,
  many,
  notFound,
  poll,
  rest,
  run,
  settle,
  stepLog,
  wait,
  type Step,
} from '../_support/workflows.ts';
import { ASSISTANT_TOOLS, assistantLive, waitsForApproval } from './helpers-actions-b.ts';
import { lostRight } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const BASE = [...RUN_TOOLS, ...CAST_TOOLS] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.delete-record.ac1': [...BASE, 'contacts.list'],
  'workflows.action.delete-record.ac2': [...BASE, 'needs-attention.list'],
  'workflows.action.delete-record.ac3': [...BASE, 'contacts.restore'],
  'workflows.action.delete-record.ac4': [...BASE, ...ASSISTANT_TOOLS],
  'workflows.action.delete-record.ac5': [...BASE, 'contacts.restore'],
};

const remove = (): Step => ({ id: key('del'), kind: 'delete' });
const ended = (e: { status: string }) => e.status !== 'active';

export default {
  'workflows.action.delete-record.ac1': async ({ h, expect }) => {
    const welcome = await live(h, expect, 'Welcome series', manual([wait(1, 'days')]));
    const cleanUp = await live(h, expect, 'Clean up', manual([remove()]));
    const c = await cast(h, expect, 'Cy');
    const active = await run(h, expect, welcome.id, c.id);
    expect.equal(active.waitingOn?.kind, 'wait', "Cy is active in 'Welcome series', at its wait");
    const e = await run(h, expect, cleanUp.id, c.id);
    expect.equal(e.status, 'finished', "Cy passes 'Clean up'");
    await notFound(expect, rest(h, ADMIN), c.id, 'Cy is in the trash');
    const trash = await done(expect, rest(h, OWNER), C.ContactList, { trash: true, filter: { field: 'email', op: 'is', value: ident(h, 'cy@example.com') } }, 'listing the trash');
    expect.ok(trash.contacts.some((x) => x.id === c.id), 'the trash holds Cy');
    await loggedByWorkflow(h, expect, c.id, cleanUp.id, 'Sam', 'the delete');
    const other = await settle(h, expect, active.id, ended, "Cy's Enrollment in 'Welcome series' to end");
    expect.equal(other.status, 'ended', "Cy's Enrollment in 'Welcome series' ends");
  },

  'workflows.action.delete-record.ac2': async ({ h, expect }) => {
    const step = remove();
    const c = await cast(h, expect, 'Cy');
    await lostRight(h, expect, { name: 'Clean up', definition: manual([step]), recordId: c.id, module: 'contacts', action: 'delete', stepId: step.id }, async () => {
      await getContact(expect, rest(h, ADMIN), c.id);
    });
  },

  'workflows.action.delete-record.ac3': async ({ h, expect }) => {
    const step = remove();
    const wf = await live(h, expect, 'Clean up', manual([wait(1, 'minutes'), step]));
    const c = await cast(h, expect, 'Cy');
    const started = await enrol(h, expect, wf.id, c.id);
    await done(expect, rest(h, OWNER), C.ContactDelete, { id: c.id }, 'Cy goes to the trash by hand');
    const held = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'paused', 'her Enrollment to hold');
    expect.equal(held.status, 'active', 'her Enrollment is held, not ended');
    expect.equal(held.waitingOn?.reason, 'Its Contact is in the trash.', 'it says why it holds');
    await h.clock.advance(2 * 60_000);
    const still = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'paused', 'her Enrollment past its wait');
    expect.equal(still.status, 'active', 'still held past the wait');
    expect.equal(logOf(still, step.id), undefined, 'the delete step ran nothing for her while she was in the trash');
    await done(expect, rest(h, OWNER), C.ContactRestore, { id: c.id }, 'restoring Cy');
    await h.clock.advance(60_000);
    const e = await settle(h, expect, started.id, ended, 'her Enrollment to go on through the delete step', 'Sam', 60_000);
    expect.equal(e.status, 'finished', 'restored, she goes on to the end');
    expect.equal(stepLog(expect, e, step.id, 'the delete step, once she is back').outcome, 'done', 'the delete step runs once she is back');
    await notFound(expect, rest(h, ADMIN), c.id, 'the delete step moved her to the trash');
  },

  'workflows.action.delete-record.ac4': async ({ h, expect }) => {
    const { workflow } = await assistantLive(h, expect, 'Tidy up', manual([remove()]));
    const ids = await many(h, expect, 101);
    const first = ids.slice(0, 100);
    const last = ids[100] ?? '';
    await done(expect, rest(h, 'Sam'), W.Enrol, { workflowId: workflow.id, recordIds: first }, 'Sam enrols 100 Contacts');
    await poll(async () => {
      const list = await done(expect, rest(h, 'Sam'), W.EnrollmentList, { workflowId: workflow.id, status: ['finished', 'ended'], limit: 200 }, 'listing finished Enrollments');
      return list.enrollments.length >= 100 ? list : null;
    }, 'the workflow to delete 100 Contacts', 120_000);
    const started = await enrol(h, expect, workflow.id, last);
    const e = await settle(h, expect, started.id, waitsForApproval, 'the 101st delete to wait for a person');
    expect.equal(e.waitingOn?.kind, 'approval', 'the delete waits in the Approvals list');
    expect.equal((await getContact(expect, rest(h, ADMIN), last)).deletedAt, null, 'the 101st Contact stays until a person approves');
  },

  'workflows.action.delete-record.ac5': async ({ h, expect }) => {
    const welcome = await live(h, expect, 'Welcome series', manual([wait(1, 'days')]));
    const cleanUp = await live(h, expect, 'Clean up', manual([remove()]));
    const c = await cast(h, expect, 'Cy');
    const active = await run(h, expect, welcome.id, c.id);
    await run(h, expect, cleanUp.id, c.id);
    await settle(h, expect, active.id, ended, "Cy's Enrollment in 'Welcome series' to end");
    await done(expect, rest(h, OWNER), C.ContactRestore, { id: c.id }, 'restoring Cy');
    expect.equal((await getContact(expect, rest(h, ADMIN), c.id)).deletedAt, null, 'Cy is back');
    const after = await done(expect, rest(h, 'Sam'), W.EnrollmentGet, { id: active.id }, "reading Cy's old Enrollment");
    expect.equal(after.status, 'ended', 'her ended Enrollment stays ended');
  },
} satisfies Bindings;
