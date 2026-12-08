// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { holdJob } from '../../tests/src/hold.ts';
import { ADMIN, HARBOR_ADMIN, OWNER, P, account, as, lacking, listedForApproval, sub, waits } from '../_support/platform.ts';
import { N, O, SETUP_TOOLS, apply, dental, inSub, setupOf, stageNames } from '../_support/setup.ts';
import { call, done, mentions, refused, withRole, forbidden } from '../_support/steps.ts';

const SETUP = [...SETUP_TOOLS, 'pipelines.get'];
const cedar = (h: Parameters<typeof sub>[0]) => [sub(h, 'Cedar')];

export const uses: BindingFile['uses'] = {
  'snapshots.apply.ac1': SETUP,
  'snapshots.apply.ac2': [...SETUP, 'pipelines.update', 'pipelines.list', 'pipelines.delete'],
  'snapshots.apply.ac3': [...SETUP, 'activity-log.undo'],
  'snapshots.apply.ac4': SETUP,
  'snapshots.apply.ac5': SETUP,
  'snapshots.apply.ac6': [...SETUP, 'snapshots.update', 'snapshots.delete'],
  'snapshots.apply.ac7': [...SETUP, 'roles.create', 'snapshots.create', 'approvals.list'],
  'snapshots.apply.ac8': SETUP,
  'snapshots.apply.ac9': SETUP,
};

export default {
  'snapshots.apply.ac1': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const job = await apply(h, expect, { id: snap.id, version: 1, subAccountIds: cedar(h) }, "applying 'Dental starter' to Cedar");
    const result = job.results.find((r) => r.subAccountId === sub(h, 'Cedar'))!;
    expect.equal(result.status, 'done', 'it is applied');
    expect.ok(result.copied.length > 0 && result.copied.every((c) => c.newId !== c.sourceId), 'Cedar has the pipelines and workflows with new ids');
    expect.ok(result.copied.filter((c) => c.kind === 'workflow').every((c) => c.enabled === false), 'the workflows stay off until a sending number is bound');
    const history = await done(expect, account(h), N.HistoryGet, { subAccountId: sub(h, 'Cedar') }, "Cedar's Snapshot history");
    expect.ok(history.jobs.some((j) => j.jobId === job.jobId && j.snapshotId === snap.id), "Cedar's Snapshot history lists it");
  },

  'snapshots.apply.ac2': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    const snap = await done(
      expect,
      account(h, OWNER),
      N.SnapshotCreate,
      { name: `Dental starter ${Date.now()}`, fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'pipeline', all: true }, { kind: 'workflow', all: true }] },
      'making a Snapshot of Acme',
    );
    for (const p of (await done(expect, inSub(h, 'Cedar'), O.PipelineList, {}, "Cedar's pipelines")).pipelines.filter((x) => x.name === 'Sales')) {
      await done(expect, inSub(h, 'Cedar'), O.PipelineDelete, { id: p.id }, "removing an earlier 'Sales' from Cedar");
    }
    const own = await done(expect, inSub(h, 'Cedar'), O.PipelineCreate, { name: 'Sales', stages: [{ name: 'Lead' }] }, "Cedar's own 'Sales'");
    await done(expect, inSub(h, 'Cedar'), O.PipelineUpdate, { id: own.id, stages: [{ id: own.stages[0]!.id, name: 'Lead' }, { name: 'Booked' }] }, "editing Cedar's 'Sales'");
    const preview = await done(expect, account(h), N.ApplyPreview, { id: snap.id, subAccountIds: cedar(h) }, 'previewing the apply');
    expect.ok(preview.results[0]?.clashes.some((c) => c.name === 'Sales' && c.existingId === own.id && c.editedLocally), 'the preview shows the clash');
    await apply(h, expect, { id: snap.id, subAccountIds: cedar(h) }, "applying it and keeping Cedar's 'Sales'");
    expect.equal(stageNames(await done(expect, inSub(h, 'Cedar'), O.PipelineGet, { id: own.id }, "reading Cedar's 'Sales'")), ['Lead', 'Booked'], "Cedar's 'Sales' is unchanged");
  },

  'snapshots.apply.ac3': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const own = await done(expect, inSub(h, 'Cedar'), O.PipelineCreate, { name: 'Cedar own', stages: [{ name: 'Open' }] }, "Cedar's own pipeline");
    const job = await apply(h, expect, { id: snap.id, subAccountIds: cedar(h) }, 'applying it to Cedar');
    await done(expect, account(h), P.ActivityUndo, { entryId: job.entryId! }, 'undoing the apply');
    for (const c of job.results[0]!.copied.filter((x) => x.kind === 'pipeline')) {
      expect.refused(await call(inSub(h, 'Cedar'), O.PipelineGet, { id: c.newId }), 'not_found', `the copied '${c.name}' leaves Cedar`);
    }
    expect.done(await call(inSub(h, 'Cedar'), O.PipelineGet, { id: own.id }), "Cedar's own items are untouched");
  },

  'snapshots.apply.ac4': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    await withRole(h, HARBOR_ADMIN, lacking('snapshots', ['edit']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), N.SnapshotApply, { id: snap.id, subAccountIds: cedar(h) }), 'applying without edit in Snapshots');
    });
  },

  'snapshots.apply.ac5': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    expect.refused(await call(as(h, 'Lee', null), N.SnapshotApply, { id: snap.id, subAccountIds: [sub(h, 'Acme')] }), 'not_found', 'Lee applying it to Acme');
  },

  'snapshots.apply.ac6': async ({ h, expect }) => {
    await setupOf(h, expect, 'Acme');
    const snap = await done(expect, account(h), N.SnapshotCreate, { name: 'Two versions', fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'pipeline', all: true }] }, 'a Snapshot');
    await done(expect, account(h), N.SnapshotUpdate, { id: snap.id }, 'version 2');
    await done(expect, account(h), N.SnapshotDelete, { id: snap.id, version: 1 }, 'deleting version 1');
    const text = refused(expect, await call(account(h), N.SnapshotApply, { id: snap.id, version: 1, subAccountIds: cedar(h) }), 'invalid_input', 'applying version 1', 'version');
    mentions(expect, text, ['1'], 'the error names the missing version');
  },

  'snapshots.apply.ac7': async ({ h, expect }) => {
    await done(expect, as(h, ADMIN), P.RoleCreate, { name: `Dental desk ${Date.now()}`, rights: { contacts: ['view'] } }, 'a Role in Acme');
    const snap = await done(expect, account(h), N.SnapshotCreate, { name: 'With a Role', fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'role', all: true }] }, "'Dental starter' holding a Role");
    const assistant = h.assistant(OWNER, { subAccount: null });
    const id = waits(expect, await call(assistant.driver('mcp'), N.SnapshotApply, { id: snap.id, subAccountIds: cedar(h) }), 'the assistant applying it to Cedar');
    await listedForApproval(h, expect, id, OWNER, null);
    const history = await done(expect, account(h), N.HistoryGet, { snapshotId: snap.id }, 'its history');
    expect.equal(history.jobs.length, 0, 'nothing is copied until then');
  },

  'snapshots.apply.ac8': async ({ h, expect }) => {
    const stamp = Date.now().toString(36);
    const names = ['Implants', 'Ortho', 'Whitening'].map((n) => `${n} ${stamp}`);
    const made = [];
    for (const name of names) made.push(await done(expect, inSub(h, 'Acme'), O.PipelineCreate, { name, stages: [{ name: 'New' }, { name: 'Booked' }] }, `'${name}' in Acme`));
    const snap = await done(expect, account(h, OWNER), N.SnapshotCreate, { name: `Dental starter ${stamp}`, fromSubAccountId: sub(h, 'Acme'), items: made.map((p) => ({ kind: 'pipeline' as const, id: p.id })) }, "making 'Dental starter'");
    const cedarId = sub(h, 'Cedar');
    const inCedar = async (): Promise<string[]> => (await done(expect, inSub(h, 'Cedar'), O.PipelineList, {}, "Cedar's pipelines")).pipelines.map((p) => p.name).filter((n) => names.includes(n));
    const jobs = async () => (await done(expect, account(h), N.HistoryGet, { subAccountId: cedarId }, "Cedar's Snapshot history")).jobs.filter((j) => j.snapshotId === snap.id);
    const held = await holdJob(h, 'snapshots.apply', cedarId, names[1]);
    const first = call(account(h), N.SnapshotApply, { id: snap.id, subAccountIds: [cedarId] });
    try {
      await held.reached(`the apply placing '${names[1] ?? ''}' in Cedar`);
      await held.crash();
    } finally {
      await held.release();
    }
    await first;
    const stopped = await jobs();
    expect.ok(stopped.length === 1 && stopped[0]?.status !== 'finished', `the apply that stopped halfway shows in Cedar's history, to retry it: got ${JSON.stringify(stopped.map((j) => [j.status, j.attempt]))} and Cedar has ${JSON.stringify(await inCedar())}`);
    const retried = await apply(h, expect, { id: snap.id, subAccountIds: [cedarId], retryOf: stopped[0]!.jobId }, 'retrying it');
    expect.equal([retried.status, retried.attempt], ['finished', 2], 'the retry finishes, as the second attempt');
    expect.equal((await inCedar()).sort(), [...names].sort(), 'Cedar has each pipeline once: none copied twice');
    expect.equal((await jobs()).map((j) => j.attempt).sort(), [1, 2], 'the history shows both attempts');
  },

  'snapshots.apply.ac9': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const job = await apply(h, expect, { id: snap.id, subAccountIds: [sub(h, 'Birch'), sub(h, 'Cedar')] }, 'applying it to Birch and Cedar at once');
    expect.equal(job.results.map((r) => r.subAccountId).sort(), [sub(h, 'Birch'), sub(h, 'Cedar')].sort(), 'one job shows a result for each Sub-account');
  },
} satisfies Bindings;
