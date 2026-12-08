// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { holdWrite } from '../../tests/src/hold.ts';
import { HARBOR_ADMIN, P, account, as, lacking, sub } from '../_support/platform.ts';
import { N, SETUP_TOOLS, W, apply, rewrite, texting, updateApplied, waitJob, workflow } from '../_support/setup.ts';
import { ada, bob, call, clock, done, forbidden, getContact, mentions, passTo, refused, withRole } from '../_support/steps.ts';
import { addTag, enrol, manual, publish, settle, wait } from '../_support/workflows.ts';

let made = 0;

async function twoVersions(h: Harness, expect: Expect) {
  const stamp = `${Date.now().toString(36)}${++made}`;
  const name = `Welcome ${stamp}`;
  const welcome = await workflow(h, expect, 'Birch', name, texting('Welcome'));
  const snap = await done(expect, account(h), N.SnapshotCreate, { name: `Dental starter ${stamp}`, fromSubAccountId: sub(h, 'Birch'), items: [{ kind: 'workflow', id: welcome.id }] }, 'version 1');
  const job = await apply(h, expect, { id: snap.id, version: 1, subAccountIds: [sub(h, 'Acme'), sub(h, 'Cedar')] }, 'Acme and Cedar applying version 1');
  const body = `Welcome, changed ${Date.now()}`;
  await rewrite(h, expect, 'Birch', welcome.id, texting(body), "changing Birch's 'Welcome'");
  const v2 = await done(expect, account(h), N.SnapshotUpdate, { id: snap.id }, 'version 2');
  const copied = (subAccount: string) => {
    const copy = job.results.find((r) => r.subAccountId === sub(h, subAccount))?.copied.find((c) => c.kind === 'workflow' && c.name === name);
    if (!copy) throw new Error(`${subAccount} got no '${name}' from version 1: ${JSON.stringify(job.results)}`);
    return copy;
  };
  return { snap: v2, version: v2.latestVersion, welcome: name, welcomeIn: copied, body };
}

const both = (h: Harness) => [sub(h, 'Acme'), sub(h, 'Cedar')];
const TOOLS = [...SETUP_TOOLS, 'workflows.update', 'snapshots.create', 'snapshots.apply', 'snapshots.update'];

export const uses: BindingFile['uses'] = {
  'snapshots.update.ac1': TOOLS,
  'snapshots.update.ac2': TOOLS,
  'snapshots.update.ac4': [...TOOLS, 'activity-log.undo'],
  'snapshots.update.ac5': TOOLS,
  'snapshots.update.ac6': TOOLS,
  'snapshots.update.ac7': TOOLS,
  'snapshots.update.ac8': [...TOOLS, 'snapshots.jobs.pause', 'workflows.get'],
  'snapshots.update.ac3': [...TOOLS, 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'contacts.get'],
};


export default {
  'snapshots.update.ac8': async ({ h, expect }) => {
    const { snap, version, welcomeIn, body } = await twoVersions(h, expect);
    const cedar = sub(h, 'Cedar');
    const cedarWelcome = async () => JSON.stringify(await done(expect, as(h, 'Cedar Admin', 'Cedar'), W.WorkflowGet, { id: welcomeIn('Cedar').newId }, "reading Cedar's 'Welcome'"));
    const held = await holdWrite(h, 'workflows', { sub_account_id: cedar });
    let jobId = '';
    try {
      jobId = (await done(expect, account(h), N.UpdateApplied, { id: snap.id, version, subAccountIds: both(h), stageSize: 1 }, 'updating Acme and Cedar, one Sub-account per stage')).jobId;
      await held.reached("the update's turn at Cedar");
      const paused = await done(expect, account(h), N.JobPause, { jobId }, 'pausing it after Acme');
      expect.equal(paused.status, 'paused', 'the job is paused');
    } finally {
      await held.release();
    }
    const after = await waitJob(h, expect, jobId);
    expect.equal(after.status, 'paused', 'it stays paused');
    expect.equal(after.results.find((r) => r.subAccountId === sub(h, 'Acme'))?.status, 'done', 'Acme is updated');
    expect.equal(after.results.find((r) => r.subAccountId === cedar)?.status, 'pending', 'Cedar waits');
    expect.ok(!(await cedarWelcome()).includes(body), "Cedar's 'Welcome' is unchanged while paused");
    await done(expect, account(h), N.JobPause, { jobId, resume: true }, 'resuming it');
    const resumed = await waitJob(h, expect, jobId);
    expect.equal([resumed.status, resumed.results.find((r) => r.subAccountId === cedar)?.status], ['finished', 'done'], 'after the resume Cedar is updated and the job finishes');
    expect.ok((await cedarWelcome()).includes(body), "Cedar's 'Welcome' now runs version 2");
  },

  'snapshots.update.ac1': async ({ h, expect }) => {
    const { snap, version, welcome } = await twoVersions(h, expect);
    const preview = await done(expect, account(h), N.UpdatePreview, { id: snap.id, version, subAccountIds: both(h) }, 'previewing the update');
    expect.equal(preview.results.map((r) => r.subAccountId).sort(), both(h).sort(), 'the preview names both');
    expect.ok(preview.results.every((r) => r.changed.some((c) => c.kind === 'workflow' && c.name === welcome)), 'and the changed workflow');
    const job = await updateApplied(h, expect, { id: snap.id, version, subAccountIds: both(h) }, 'updating both to version 2');
    expect.ok(job.results.every((r) => r.status === 'done'), "both run version 2 of 'Welcome'");
    expect.ok(job.entryId, 'under one grouped Activity log entry');
  },

  'snapshots.update.ac2': async ({ h, expect }) => {
    const { snap, version, welcome, welcomeIn } = await twoVersions(h, expect);
    await rewrite(h, expect, 'Cedar', welcomeIn('Cedar').newId, texting('Cedar says hi'), "Cedar editing its own 'Welcome'");
    const preview = await done(expect, account(h), N.UpdatePreview, { id: snap.id, version, subAccountIds: both(h) }, 'previewing');
    expect.ok(preview.results.find((r) => r.subAccountId === sub(h, 'Cedar'))?.editedLocally.some((e) => e.name === welcome), "Cedar's 'Welcome' is shown as edited");
    const job = await updateApplied(h, expect, { id: snap.id, version, subAccountIds: both(h) }, 'updating both');
    expect.ok(job.results.find((r) => r.subAccountId === sub(h, 'Cedar'))?.kept.some((k) => k.name === welcome), 'and skipped');
    expect.equal(job.results.find((r) => r.subAccountId === sub(h, 'Acme'))?.status, 'done', "Acme's is updated");
  },

  'snapshots.update.ac4': async ({ h, expect }) => {
    const { snap, version } = await twoVersions(h, expect);
    const job = await updateApplied(h, expect, { id: snap.id, version, subAccountIds: both(h) }, 'updating both');
    await done(expect, account(h), P.ActivityUndo, { entryId: job.entryId! }, 'undoing the update');
    const preview = await done(expect, account(h), N.UpdatePreview, { id: snap.id, version, subAccountIds: both(h) }, 'previewing again');
    expect.ok(preview.results.length === 2 && preview.results.every((r) => r.from === 1), "both are back on version 1 of 'Welcome' in one step");
  },

  'snapshots.update.ac5': async ({ h, expect }) => {
    const { snap, version } = await twoVersions(h, expect);
    await withRole(h, HARBOR_ADMIN, lacking('snapshots', ['edit']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), N.UpdateApplied, { id: snap.id, version, subAccountIds: [sub(h, 'Acme')] }), 'updating without edit in Snapshots');
    });
  },

  'snapshots.update.ac6': async ({ h, expect }) => {
    const { snap, version } = await twoVersions(h, expect);
    const preview = await done(expect, as(h, 'Lee', null), N.UpdatePreview, { id: snap.id, version }, 'Lee previewing every Sub-account using it');
    expect.equal(preview.results.map((r) => r.subAccountId), [sub(h, 'Cedar')], 'only Cedar is offered');
    await updateApplied(h, expect, { id: snap.id, version }, 'Lee updating', 'Lee');
    const owner = await done(expect, account(h), N.UpdatePreview, { id: snap.id, version, subAccountIds: [sub(h, 'Acme')] }, "the Owner's view of Acme");
    expect.equal(owner.results[0]?.from, 1, 'Acme stays on version 1');
  },

  'snapshots.update.ac7': async ({ h, expect }) => {
    const { snap, version } = await twoVersions(h, expect);
    await updateApplied(h, expect, { id: snap.id, version, subAccountIds: [sub(h, 'Acme')] }, 'Acme on version 2');
    mentions(expect, refused(expect, await call(account(h), N.UpdateApplied, { id: snap.id, version, subAccountIds: [sub(h, 'Acme')] }), 'invalid_input', 'updating Acme to version 2 again', 'subAccountIds'), ['nothing to update'], 'the tool says there is nothing to update');
  },
  'snapshots.update.ac3': async ({ h, expect }) => {
    const stamp = Date.now();
    const v1 = `welcome-v1-${stamp}`;
    const v2 = `welcome-v2-${stamp}`;
    const source = await done(expect, as(h, 'Birch Admin', 'Birch'), W.WorkflowCreate, { name: `Welcome ${stamp}`, type: 'marketing', from: manual([wait(1, 'days'), addTag(v1)]) }, "Birch's 'Welcome'");
    const snap = await done(expect, account(h), N.SnapshotCreate, { name: `Welcome only ${stamp}`, fromSubAccountId: sub(h, 'Birch'), items: [{ kind: 'workflow', id: source.id }] }, 'version 1');
    const job = await apply(h, expect, { id: snap.id, version: 1, subAccountIds: [sub(h, 'Acme')] }, 'Acme applying version 1');
    const copy = job.results[0]?.copied.find((c) => c.kind === 'workflow');
    if (!copy) throw new Error(`Acme got no 'Welcome': ${JSON.stringify(job.results)}`);
    const acme = { who: 'Acme Admin', subAccount: 'Acme' };
    if (!copy.enabled) await publish(h, expect, copy.newId, acme);
    const a = await ada(h, expect);
    const first = await enrol(h, expect, copy.newId, a.id, acme);
    const waiting = await settle(h, expect, first.id, (e) => e.waitingOn !== null, 'Ada to rest at the wait', 'Acme Admin');
    expect.equal(waiting.status, 'active', 'Ada is partway through version 1');
    await done(expect, as(h, 'Birch Admin', 'Birch'), W.WorkflowUpdate, { id: source.id, definition: manual([wait(1, 'days'), addTag(v2)]) }, "changing Birch's 'Welcome'");
    const next = await done(expect, account(h), N.SnapshotUpdate, { id: snap.id }, 'version 2');
    const updated = await updateApplied(h, expect, { id: snap.id, version: next.latestVersion, subAccountIds: [sub(h, 'Acme')] }, 'updating Acme to version 2');
    expect.equal(updated.results[0]?.status, 'done', 'Acme is updated');
    const b = await bob(h, expect);
    const later = await enrol(h, expect, copy.newId, b.id, acme);
    await settle(h, expect, later.id, (e) => e.waitingOn !== null, 'Bob to rest at the wait', 'Acme Admin');
    await passTo(h, clock(h) + 2 * 86_400_000);
    const ada1 = await settle(h, expect, first.id, (e) => e.status !== 'active', "Ada's Enrollment to finish", 'Acme Admin');
    const bob2 = await settle(h, expect, later.id, (e) => e.status !== 'active', "Bob's Enrollment to finish", 'Acme Admin');
    expect.equal(ada1.version, waiting.version, 'Ada finishes on the version she started on');
    expect.ok(bob2.version > ada1.version, `new Enrollments use version 2 (Ada ${ada1.version}, Bob ${bob2.version})`);
    const tags = async (id: string) => (await getContact(expect, as(h, 'Acme Admin', 'Acme'), id)).tags.map((t) => t.name);
    expect.equal([(await tags(a.id)).includes(v1), (await tags(a.id)).includes(v2)], [true, false], 'Ada finishes on version 1');
    expect.equal([(await tags(b.id)).includes(v1), (await tags(b.id)).includes(v2)], [false, true], 'Bob runs version 2');
  },
} satisfies Bindings;
