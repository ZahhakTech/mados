// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { channelAccount, ACCOUNT_TOOLS } from '../_support/messaging.ts';
import { OWNER, P, account, as, sub, waits } from '../_support/platform.ts';
import * as A from '../contracts/account.ts';
import { S, copyIn, item, waitPush, type Item } from '../_support/setup.ts';
import { LEE, W, addTag, call, cast, done, manual, sms, wait, type Definition } from '../_support/workflows.ts';
import { DAY } from './helpers-clock.ts';
import { poll } from '../_support/steps.ts';

const BIRCH_ADMIN = 'Birch Admin';
const CEDAR_ADMIN = 'Cedar Admin';

const v1 = (): Definition => manual([sms('Sorry we missed your call, we will call you back.')]);
const v2 = (): Definition => manual([sms('Sorry we missed your call. Book a time: https://acme.example/book'), addTag('missed-call')]);
const shared = (definition: Definition) => ({ type: 'marketing', draft: definition });

async function textBack(h: Harness, expect: Expect, definition = v1()): Promise<Item> {
  const made = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'workflow', name: 'Missed call text-back', definition: shared(definition) }, "Harbor's workflow 'Missed call text-back'");
  return (await done(expect, account(h, OWNER), S.SharedItemLink, { id: made.id, subAccountIds: [sub(h, 'Birch'), sub(h, 'Cedar')] }, 'linking it to Birch and Cedar')).item;
}

async function chooseBirchNumber(h: Harness, expect: Expect, it: Item): Promise<Item> {
  const number = await channelAccount(h, expect, 'Birch main number');
  const out = await done(expect, account(h, LEE), S.SharedItemLink, { id: it.id, subAccountIds: [sub(h, 'Birch')], bindings: { [sub(h, 'Birch')]: { 'sending-number': number.id } } }, "Lee choosing 'Birch main number'");
  return out.item;
}

async function copyWorkflow(h: Harness, expect: Expect, it: Item, subAccount: string, who: string) {
  return done(expect, as(h, who, subAccount), W.WorkflowGet, { id: copyIn(h, it, subAccount).objectId }, `reading ${subAccount}'s copy`);
}

const LINK = ['shared-items.create', 'shared-items.link', 'shared-items.get', 'workflows.list', 'workflows.get', 'workflows.create', 'workflows.update', 'workflows.publish', ...ACCOUNT_TOOLS] as const;

export const uses: BindingFile['uses'] = {
  'workflows.shared.ac1': LINK,
  'workflows.shared.ac2': [...LINK, 'shared-items.lock'],
  'workflows.shared.ac3': [...LINK, 'shared-items.publish', 'shared-items.pushes.get'],
  'workflows.shared.ac4': [...LINK, 'shared-items.publish', 'shared-items.pushes.get', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create'],
  'workflows.shared.ac5': [...LINK, 'shared-items.override', 'shared-items.publish', 'shared-items.pushes.get'],
  'workflows.shared.ac6': [...LINK, 'shared-items.publish', 'shared-items.pushes.get', 'shared-items.pushes.rollback'],
  'workflows.shared.ac7': [...LINK, 'shared-items.publish', 'approvals.list', 'clients.create'],
};

export default {
  'workflows.shared.ac1': async ({ h, expect }) => {
    const it = await textBack(h, expect);
    for (const [subAccount, who] of [['Birch', BIRCH_ADMIN], ['Cedar', CEDAR_ADMIN]] as const) {
      const copy = copyIn(h, it, subAccount);
      expect.equal(copy.enabled, false, `${subAccount}'s copy stays off until a sender number is chosen`);
      expect.ok(copy.bindings.some((b) => b.value === null), `${subAccount}'s copy asks for its sender number`);
      expect.equal((await copyWorkflow(h, expect, it, subAccount, who)).liveVersion, null, `${subAccount}'s copy is not live`);
    }
    const after = await chooseBirchNumber(h, expect, it);
    expect.equal(copyIn(h, after, 'Birch').enabled, true, "once Lee chooses 'Birch main number', Birch's copy is on");
    const birch = await copyWorkflow(h, expect, after, 'Birch', BIRCH_ADMIN);
    expect.equal([birch.status, birch.liveVersion], ['published', 1], "Birch's copy goes live as version 1");
    expect.equal(copyIn(h, after, 'Cedar').enabled, false, "Cedar's copy stays off");
  },

  'workflows.shared.ac2': async ({ h, expect }) => {
    const it = await chooseBirchNumber(h, expect, await textBack(h, expect));
    await done(expect, account(h, OWNER), S.SharedItemLock, { id: it.id, locked: true }, 'Harbor locks it');
    const before = await copyWorkflow(h, expect, it, 'Birch', LEE);
    const outcome = await call(as(h, LEE, 'Birch'), W.WorkflowUpdate, { id: before.id, definition: manual([sms('Changed by Lee')]) });
    expect.refused(outcome, 'forbidden', "Lee changing a step in Birch's locked copy");
    const message = outcome.ok ? '' : outcome.error.message;
    expect.ok(/lock/i.test(message) && /account|harbor/i.test(message), `the error says the Account locked it, got ${message}`);
    expect.equal((await copyWorkflow(h, expect, it, 'Birch', LEE)).draft, before.draft, 'the copy is unchanged');
  },

  'workflows.shared.ac3': async ({ h, expect }) => {
    const it = await chooseBirchNumber(h, expect, await textBack(h, expect));
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: it.id, definition: shared(v2()) }, 'pushing version 2 to Birch and Cedar');
    const push = await waitPush(h, expect, out.push?.id ?? '');
    const birch = push.results.find((r) => r.subAccountId === sub(h, 'Birch'));
    const cedar = push.results.find((r) => r.subAccountId === sub(h, 'Cedar'));
    expect.equal(birch?.status, 'updated', 'Birch updates');
    expect.ok(cedar?.status !== 'updated' && /binding|sender|number/i.test(cedar?.reason ?? ''), `Cedar is reported as waiting for its bindings, got ${JSON.stringify(cedar)}`);
    expect.ok(JSON.stringify((await copyWorkflow(h, expect, await item(h, expect, it.id), 'Birch', BIRCH_ADMIN)).draft).includes('missed-call'), "Birch's copy has version 2's steps");
  },

  'workflows.shared.ac4': async ({ h, expect }) => {
    const it = await chooseBirchNumber(h, expect, await textBack(h, expect, manual([wait(2, 'days'), addTag('v1-done')])));
    const birchWorkflow = copyIn(h, it, 'Birch').objectId;
    const z = await cast(h, expect, 'Zygmunt');
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    const zyg = (await done(expect, birch, W.Enrol, { workflowId: birchWorkflow, recordIds: [z.id] }, 'Zygmunt enrolled in Birch')).enrollments[0];
    await h.engine?.settle();
    const midway = await poll(async () => {
      const e = await done(expect, birch, W.EnrollmentGet, { id: zyg?.id ?? '' }, 'Zygmunt mid-way');
      return e.waitingOn?.kind === 'wait' || e.status !== 'active' ? e : null;
    }, 'Zygmunt to reach the wait', 15_000);
    expect.equal([midway.version, midway.waitingOn?.kind], [1, 'wait'], 'Zygmunt is mid-way through version 1');
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: it.id, definition: shared(manual([wait(2, 'days'), addTag('v2-done')])) }, 'pushing version 2');
    await waitPush(h, expect, out.push?.id ?? '');
    await h.clock.advance(2 * DAY + 60_000);
    const finished = await done(expect, birch, W.EnrollmentGet, { id: zyg?.id ?? '' }, 'Zygmunt after the wait');
    expect.equal([finished.version, finished.status], [1, 'finished'], 'Zygmunt finishes on version 1');
    const fresh = await cast(h, expect, 'Zygmunt');
    const next = (await done(expect, birch, W.Enrol, { workflowId: birchWorkflow, recordIds: [fresh.id] }, 'a new Birch Enrollment')).enrollments[0];
    expect.equal((await done(expect, birch, W.EnrollmentGet, { id: next?.id ?? '' }, 'the new Enrollment')).version, 2, 'new Birch Enrollments get version 2');
  },

  'workflows.shared.ac5': async ({ h, expect }) => {
    const it = await textBack(h, expect);
    const copy = await done(expect, as(h, CEDAR_ADMIN, 'Cedar'), S.SharedItemOverride, { id: it.id }, "Cedar's Admin overrides its copy");
    expect.equal(copy.state, 'overridden', "Cedar's copy stops following");
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: it.id, definition: shared(v2()) }, 'the next push');
    const cedar = out.preview.skipped.find((s) => s.subAccountId === sub(h, 'Cedar'));
    expect.ok(cedar && /overrid/i.test(cedar.reason), `the push skips Cedar and says why, got ${JSON.stringify(out.preview)}`);
  },

  'workflows.shared.ac6': async ({ h, expect }) => {
    const it = await textBack(h, expect);
    const bound = await chooseBirchNumber(h, expect, it);
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: bound.id, definition: shared(v2()) }, 'pushing version 2');
    await waitPush(h, expect, out.push?.id ?? '');
    const before = (await copyWorkflow(h, expect, bound, 'Birch', BIRCH_ADMIN)).liveVersion ?? 0;
    await done(expect, account(h, OWNER), S.PushRollback, { id: out.push?.id ?? '' }, 'rolling the push back');
    const after = await copyWorkflow(h, expect, await item(h, expect, bound.id), 'Birch', BIRCH_ADMIN);
    expect.ok((after.liveVersion ?? 0) > before, `the following copy is live on a new version, got ${after.liveVersion} after ${before}`);
    expect.ok(!JSON.stringify(after.draft).includes('missed-call'), "with version 1's steps again");
  },

  'workflows.shared.ac7': async ({ h, expect }) => {
    const made = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'workflow', name: 'Missed call text-back', definition: shared(v1()) }, "Harbor's workflow 'Missed call text-back'");
    const forty = [sub(h, 'Acme'), sub(h, 'Birch'), sub(h, 'Cedar')];
    for (let i = forty.length; i < 40; i++) {
      forty.push((await done(expect, account(h, OWNER), A.ClientsCreate, { name: `Client ${i + 1} ${made.id.slice(-6)}`, timeZone: 'Europe/Paris' }, `adding Sub-account ${i + 1}`)).id);
    }
    await done(expect, account(h, OWNER), S.SharedItemLink, { id: made.id, subAccountIds: forty }, 'linking it to 40 Sub-accounts');
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const id = waits(expect, await call(assistant, S.SharedItemPublish, { id: made.id, definition: shared(v2()) }), 'the assistant pushes version 2');
    const listed = await done(expect, account(h, OWNER), P.ApprovalList, { status: 'waiting' }, 'reading the Approvals list');
    const request = listed.approvals.find((a) => a.id === id);
    expect.ok(request && forty.every((s) => JSON.stringify(request).includes(s)), 'the push waits in the Approvals list with the 40 Sub-accounts named');
    const now = await item(h, expect, made.id);
    expect.ok(now.copies.length === 40 && now.copies.every((c) => c.version === 1), 'no copy changes until a person approves');
  },
} satisfies Bindings;
