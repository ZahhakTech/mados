// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, LEE, OWNER, R, W, call, chain, done, field, forbidden, key, live, poll, rest, trigger, wait, type Enrollment,
} from '../_support/workflows.ts';
import * as PL from '../contracts/platform.ts';
import { entriesBy } from './helpers-run.ts';

const CREATED = trigger(W.TRIGGERS.contactCreated);

async function contactIn(h: Harness, expect: Expect, subAccount: string, name = 'Newcomer') {
  const who = subAccount === 'Acme' ? OWNER : `${subAccount} Admin`;
  return done(expect, rest(h, who, subAccount), C.ContactCreate, { firstName: name, email: `${key('c').toLowerCase()}@example.com` }, `adding a Contact in ${subAccount}`);
}

async function accountEnrollments(h: Harness, expect: Expect, workflowId: string, who: string) {
  return (await done(expect, rest(h, who, null), W.EnrollmentList, { workflowId, limit: 200 }, 'listing the Account workflow\'s Enrollments')).enrollments;
}

async function enrolledHere(h: Harness, expect: Expect, workflowId: string, recordId: string, who: string): Promise<Enrollment> {
  const found = await poll(async () => (await accountEnrollments(h, expect, workflowId, who)).find((e) => e.record?.id === recordId) ?? null, 'the Contact to be enrolled');
  return poll(async () => {
    const e = await done(expect, rest(h, who, null), W.EnrollmentGet, { id: found.id }, 'reading the Enrollment');
    return e.status !== 'active' || e.waitingOn !== null ? e : null;
  }, 'the Enrollment to rest');
}

const RUN = ['workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.account.ac1': [...RUN, 'notifications.list'],
  'workflows.account.ac3': [...RUN],
  'workflows.account.ac4': [...RUN, 'custom-fields.list', 'custom-fields.create'],
  'workflows.account.ac5': [...RUN, 'users.reach.set'],
  'workflows.account.ac6': [...RUN, 'contacts.get'],
};

export default {
  'workflows.account.ac1': async ({ h, expect }) => {
    const wf = await live(h, expect, 'New client Contact', chain([CREATED], [{ id: key('notify'), kind: 'notify', to: [{ userId: h.world.user(OWNER).id }], title: 'New Contact in a client' }]), {
      who: OWNER,
      subAccount: null,
    });
    expect.equal(wf.subAccountId, null, 'it is an Account workflow');
    const c = await contactIn(h, expect, 'Cedar');
    await enrolledHere(h, expect, wf.id, c.id, OWNER);
    const note = await poll(async () => {
      const list = await done(expect, rest(h, OWNER, 'Cedar'), R.NotificationList, {}, "reading the Owner's Notifications");
      return list.notifications.find((n) => n.recordId === c.id) ?? null;
    }, 'the Owner to be notified');
    expect.ok(note, 'the Owner gets a Notification naming the Cedar Contact');
    const byWorkflow = await entriesBy(h, 'workflow', wf.id);
    expect.ok(byWorkflow.length > 0, 'the Activity log names the Account workflow');
  },
  'workflows.account.ac2': async ({ h, expect }) => {
    for (const d of h.as(ADMIN, { subAccount: null }).drivers) {
      forbidden(expect, await call(d, W.WorkflowCreate, { name: 'Every client', type: 'marketing' }), `Acme's Admin creates an Account workflow over ${d.surface}`);
    }
  },
  'workflows.account.ac3': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Client welcome', chain([CREATED], [wait(10, 'minutes')]), { who: LEE, subAccount: null });
    const inAcme = await contactIn(h, expect, 'Acme');
    const inBirch = await contactIn(h, expect, 'Birch');
    await enrolledHere(h, expect, wf.id, inBirch.id, LEE);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const records = (await accountEnrollments(h, expect, wf.id, OWNER)).map((e) => e.record?.id ?? null);
    expect.ok(records.includes(inBirch.id), 'the Birch Contact is enrolled');
    expect.ok(!records.includes(inAcme.id), 'nothing about the Acme Contact reaches the workflow');
  },
  'workflows.account.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Internal code', 'Acme');
    const step = key('upd');
    const wf = await live(h, expect, 'Client codes', chain([CREATED], [{ id: step, kind: 'update', changes: [{ field: 'internal-code', op: 'set', value: 'NEW' }] }]), { who: OWNER, subAccount: null });
    const c = await contactIn(h, expect, 'Birch');
    const e = await enrolledHere(h, expect, wf.id, c.id, OWNER);
    const entry = e.log.find((l) => l.stepId === step);
    expect.equal(entry?.outcome, 'skipped', 'the step skips');
    expect.ok(/internal code|internal-code|field/i.test(entry?.reason ?? ''), `with the reason that Birch has no such field, got ${entry?.reason}`);
  },
  'workflows.account.ac5': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Client welcome', chain([CREATED], [wait(10, 'minutes')]), { who: LEE, subAccount: null });
    const lee = h.world.user(LEE);
    const reach = (names: string[]) => call(rest(h, OWNER, null), PL.UsersReachSet, { userId: lee.id, reach: { subAccountIds: names.map((n) => h.world.subAccount(n).id) } });
    const extended = await reach(['Birch', 'Cedar', 'Acme']);
    expect.ok(extended.ok, `Lee's reach is extended to Acme: ${JSON.stringify(extended)}`);
    try {
      const c = await contactIn(h, expect, 'Acme');
      await enrolledHere(h, expect, wf.id, c.id, OWNER);
    } finally {
      await reach(['Birch', 'Cedar']);
    }
  },
  'workflows.account.ac6': async ({ h, expect }) => {
    const cedar = await contactIn(h, expect, 'Cedar', 'Cedarperson');
    const step = key('tool');
    const wf = await live(h, expect, 'Client tagging', chain([CREATED], [{ id: step, kind: 'tool', tool: 'records.tags.add', input: { recordId: cedar.id, tags: ['from-birch'] } }]), {
      who: OWNER,
      subAccount: null,
    });
    const birch = await contactIn(h, expect, 'Birch');
    const e = await enrolledHere(h, expect, wf.id, birch.id, OWNER);
    const entry = e.log.find((l) => l.stepId === step);
    expect.ok(entry?.outcome !== 'done', `the step is refused, got ${JSON.stringify(entry)}`);
    const after = await done(expect, rest(h, 'Cedar Admin', 'Cedar'), C.ContactGet, { id: cedar.id }, 'reading the Cedar Contact');
    expect.ok(!after.tags.some((t) => t.name === 'from-birch'), 'the Cedar Contact is unchanged: Account workflows act only inside the event\'s Sub-account');
  },
} satisfies Bindings;
