// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { RUN_TOOLS, key, live, manual, run, skipped, stepLog, type Step } from '../_support/workflows.ts';
import {
  ADMIN, M, MISSING, acceptInvite, call, cast, course, entitlementsOf, home, lessonsOf, member, named, offer, openPortal, rest, type Course, type SignedIn,
} from '../_support/memberships.ts';
import { byWorkflow, lostRight } from './helpers-actions-a.ts';

const MEMBERSHIPS = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'memberships.portal.home',
  'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.entitlements.list', 'memberships.lessons.get', 'conversations.send',
];
const TOOLS = [...RUN_TOOLS, ...MEMBERSHIPS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'workflows.action.offer-access.ac1': TOOLS,
  'workflows.action.offer-access.ac2': TOOLS,
  'workflows.action.offer-access.ac3': [...TOOLS, 'memberships.offers.delete'],
  'workflows.action.offer-access.ac4': TOOLS,
  'workflows.action.offer-access.ac5': [...TOOLS, 'memberships.entitlements.grant'],
};

const step = (action: 'grant' | 'revoke', offerId: string): Step => ({ id: key('offer'), kind: 'offer-access', action, offerId }) as Step;

async function bundle(h: Harness, expect: Expect) {
  const yoga = await course(h, expect, named('Yoga basics'));
  const made = await offer(h, expect, named('Course bundle'), [{ kind: 'course', id: yoga.id }]);
  return { yoga, bundle: made };
}

async function opens(expect: Expect, m: SignedIn, yoga: Course, what: string): Promise<boolean> {
  const listed = (await home(expect, m, what)).courses.some((c) => c.id === yoga.id);
  const lesson = await call(m.d, M.LessonsGet, { id: lessonsOf(yoga)[0]?.id ?? MISSING });
  return listed && lesson.ok;
}

export default {
  'workflows.action.offer-access.ac1': async ({ h, expect }) => {
    const { yoga, bundle: b } = await bundle(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace');
    expect.ok(!(await opens(expect, ada, yoga, 'Ada opening her portal')), "Ada cannot open 'Yoga basics' before");
    const s = step('grant', b.id);
    const wf = await live(h, expect, `Course bundle ${key('w')}`, manual([s]));
    const e = await run(h, expect, wf.id, ada.contact.id);
    expect.equal(stepLog(expect, e, s.id, 'Ada reaching the step').outcome, 'done', 'the step runs');
    expect.ok(await opens(expect, ada, yoga, 'Ada opening her portal again'), "Ada can open 'Course bundle' in the Client portal");
    const held = (await entitlementsOf(h, expect, ada.contact.id)).filter((x) => x.offerId === b.id);
    expect.equal(held.length, 1, "she holds 'Course bundle' once");
    await byWorkflow(h, expect, held[0]?.id ?? MISSING, wf.id, null, "granting Ada 'Course bundle'");
  },

  'workflows.action.offer-access.ac2': async ({ h, expect }) => {
    const { bundle: b } = await bundle(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace');
    const s = step('grant', b.id);
    const e = await lostRight(h, expect, { name: `Course bundle ${key('w')}`, definition: manual([s]), recordId: ada.contact.id, module: 'memberships', action: 'edit', stepId: s.id });
    expect.equal(e.status, 'finished', 'the Enrollment goes on');
    expect.equal((await entitlementsOf(h, expect, ada.contact.id)).filter((x) => x.offerId === b.id).length, 0, 'nothing is granted');
  },

  'workflows.action.offer-access.ac3': async ({ h, expect }) => {
    const { bundle: b } = await bundle(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace');
    const s = step('grant', b.id);
    const wf = await live(h, expect, `Course bundle ${key('w')}`, manual([s]));
    expect.done(await rest(h, ADMIN).call('memberships.offers.delete', { id: b.id }), "deleting 'Course bundle'");
    const e = await run(h, expect, wf.id, ada.contact.id);
    const entry = skipped(expect, e, s.id, [], 'Ada reaching the grant step');
    expect.ok((entry.reason ?? '').trim() !== '', `the step is skipped with the reason in Ada's log (${entry.reason ?? 'none'})`);
    expect.equal(e.status, 'finished', 'the Enrollment goes on');
    expect.equal((await entitlementsOf(h, expect, ada.contact.id)).filter((x) => x.offerId === b.id).length, 0, 'nothing is granted');
  },

  'workflows.action.offer-access.ac4': async ({ h, expect }) => {
    const { yoga, bundle: b } = await bundle(h, expect);
    await openPortal(h, expect);
    const bob = await cast(h, expect, 'Bob');
    const s = step('grant', b.id);
    const wf = await live(h, expect, `Course bundle ${key('w')}`, manual([s]));
    const mark = h.fakes.email.sent.length;
    const e = await run(h, expect, wf.id, bob.id);
    expect.equal(stepLog(expect, e, s.id, 'Bob reaching the step').outcome, 'done', 'the step runs');
    const joined = await acceptInvite(h, expect, bob, mark);
    expect.ok(await opens(expect, joined, yoga, 'Bob opening his portal once he joined'), "Bob is invited to the Client portal and gets 'Course bundle' once he joins");
  },

  'workflows.action.offer-access.ac5': async ({ h, expect }) => {
    const { yoga, bundle: b } = await bundle(h, expect);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [b.id] });
    expect.ok(await opens(expect, ada, yoga, 'Ada opening her portal'), "Ada opens 'Yoga basics' through 'Course bundle'");
    const s = step('revoke', b.id);
    const wf = await live(h, expect, `Course bundle ends ${key('w')}`, manual([s]));
    const e = await run(h, expect, wf.id, ada.contact.id);
    expect.equal(stepLog(expect, e, s.id, 'Ada reaching the step').outcome, 'done', 'the step runs');
    expect.ok(!(await opens(expect, ada, yoga, 'Ada opening her portal again')), "Ada can no longer open 'Course bundle'");
  },
} satisfies Bindings;
