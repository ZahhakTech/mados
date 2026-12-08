// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from './attack-records.ts';
import {
  EDIT_ONLY,
  NO_CONTACT_DELETE,
  NO_PUBLISH,
  NO_WORKFLOWS,
  OWNER,
  asRole,
  code,
  concurrentPatchRefused,
  credentialSecretNeverShown,
  draft,
  enrol,
  enrolOnceUnderRace,
  enrolUndoAfterStepsRefused,
  enrollmentRows,
  entryOf,
  key,
  kim,
  live,
  manual,
  note,
  ok,
  onlyNamedApproverDecides,
  otherTenantsSeeNothing,
  publish,
  publishNeedsPublishRight,
  publishWhileDiscard,
  read,
  record,
  rest,
  role,
  rotateRetiresOldAddress,
  said,
  setDraft,
  twoPublishesNumbered,
  versions,
  type Step,
  type WorkflowOut,
} from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
});
afterAll(async () => {
  await h.close();
});

const owner = () => rest(h);
const undo = (d: ReturnType<typeof rest>, entryId: string) => d.call('activity-log.undo', { entryId });

async function twoVersions(first: Step[]): Promise<WorkflowOut> {
  const wf = await live(h, manual(first));
  await setDraft(owner(), wf.id, manual([note('Second')]));
  await publish(owner(), wf.id);
  return read(h, wf.id);
}

const goto = (target: string, id = key('goto')): Step => ({ id, kind: 'goto', target });

describe('publish', () => {
  it('a User with edit but not publish in Workflows cannot publish', async () => {
    await publishNeedsPublishRight(h);
  });

  it("a step the publisher's Role may not run stops the publish", async () => {
    const wf = await draft(h, manual([{ id: key('del'), kind: 'delete', next: null }]));
    await asRole(h, 'Kim', NO_CONTACT_DELETE, async () => {
      const out = await kim(h).call('workflows.publish', { id: wf.id });
      expect(code(out), said(out)).toBe('forbidden');
    });
    expect((await read(h, wf.id)).liveVersion).toBeNull();
  });

  it('a jump back with no wait between, and a step adding Records to its own workflow with no wait before it, stop the publish', async () => {
    const a = note('A');
    const wf = await draft(h, manual([a, goto(a.id)]));
    expect(code(await owner().call('workflows.publish', { id: wf.id }))).toBe('invalid_input');
    const self = await draft(h, manual([note()]));
    await setDraft(owner(), self.id, manual([{ id: key('add'), kind: 'workflow', action: 'add', workflowIds: [self.id], next: null }]));
    expect(code(await owner().call('workflows.publish', { id: self.id }))).toBe('invalid_input');
  });

  it('regression: a jump back whose only wait is switched off is published, though the loop runs without pause', async () => {
    const a = note('A');
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'days' }, disabled: true, next: null };
    const g = goto(a.id);
    const wf = await draft(h, manual([a, { ...w, next: g.id }, g]));
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(code(out), said(out)).toBe('invalid_input');
  });

  it('regression: a jump back whose wait lasts zero seconds is published, though the loop runs without pause', async () => {
    const a = note('A');
    const g = goto(a.id);
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 0, unit: 'seconds' }, next: g.id };
    const wf = await draft(h, manual([a, w, g]));
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(code(out), said(out)).toBe('invalid_input');
  });

  it('regression: two workflows that add Records to each other with no wait are both published, a loop the self-add check would refuse', async () => {
    const a = await draft(h, manual([note()]));
    const b = await draft(h, manual([{ id: key('add'), kind: 'workflow', action: 'add', workflowIds: [a.id], next: null }], { reentry: true }));
    await setDraft(owner(), a.id, manual([{ id: key('add'), kind: 'workflow', action: 'add', workflowIds: [b.id], next: null }], { reentry: true }));
    await publish(owner(), b.id);
    const out = await owner().call('workflows.publish', { id: a.id });
    expect(code(out), said(out)).toBe('invalid_input');
  });

  it("regression: a step adding Records to another Sub-account's workflow is published", async () => {
    const birch = await live(h, manual([note()]), rest(h, OWNER, 'Birch'));
    const wf = await draft(h, manual([{ id: key('add'), kind: 'workflow', action: 'add', workflowIds: [birch.id], next: null }]));
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(code(out), said(out)).not.toBe('ok');
  });

  it('regression: a step adding Records to a workflow in the trash is published', async () => {
    const gone = await live(h, manual([note()]));
    ok(await owner().call('workflows.delete', { id: gone.id, confirm: true }), 'deleting');
    const wf = await draft(h, manual([{ id: key('add'), kind: 'workflow', action: 'add', workflowIds: [gone.id], next: null }]));
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(code(out), said(out)).toBe('invalid_input');
  });

  it("regression: a webhook step sending another Sub-account's stored credential is published", async () => {
    const cred = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('workflows.credentials.create', { name: 'Birch token', kind: 'bearer', secret: 'birch-secret' }), 'storing in Birch');
    const wf = await draft(h, manual([{ id: key('hook'), kind: 'webhook', method: 'POST', url: 'https://example.com/in', credentialId: cred.id, next: null }]));
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(code(out), said(out)).not.toBe('ok');
  });

  it("regression: an approval step naming another Account's Owner as its only approver is published", async () => {
    const step: Step = { id: key('approve'), kind: 'approval', approverIds: [h.world.user('Owner of Juniper').id], subject: 'Approve', waitHours: 24, branches: [{ id: 'approved', next: null }] };
    const wf = await draft(h, manual([step]));
    const out = await owner().call('workflows.publish', { id: wf.id });
    expect(code(out), said(out)).toBe('invalid_input');
  });

  it("regression: a tool step calling a registered tool outside the step catalogue (contacts.delete) is published by a Role without delete in Contacts", async () => {
    const wf = await draft(h, manual([{ id: key('tool'), kind: 'tool', tool: 'contacts.delete', input: { id: '{{record.id}}' }, next: null }]));
    await asRole(h, 'Kim', NO_CONTACT_DELETE, async () => {
      const out = await kim(h).call('workflows.publish', { id: wf.id });
      expect(code(out), said(out)).not.toBe('ok');
    });
  });

  it('an imported file and a copy into another Sub-account wait for their bindings, which take only objects of their own Sub-account', async () => {
    const target = await draft(h, manual([note()]));
    const source = await draft(h, manual([{ id: key('add'), kind: 'workflow', action: 'add', workflowIds: [target.id], next: null }]));
    const file = ok<{ file: string }>(await owner().call('workflows.export', { id: source.id }), 'exporting').file;
    const imported = ok<WorkflowOut>(await owner().call('workflows.import', { file }), 'importing');
    expect(imported.bindings.length).toBeGreaterThan(0);
    expect(code(await owner().call('workflows.publish', { id: imported.id }))).toBe('invalid_input');
    const birch = await draft(h, manual([note()]), rest(h, OWNER, 'Birch'));
    const bindingKey = imported.bindings[0]?.key ?? '';
    const foreign = await owner().call('workflows.update', { id: imported.id, bindings: { [bindingKey]: birch.id } });
    expect(code(foreign), said(foreign)).toBe('not_found');
    const copied = ok<WorkflowOut>(await rest(h, OWNER, null).call('workflows.copy', { id: source.id, toSubAccountId: h.world.subAccount('Birch').id }), 'copying into Birch');
    expect(copied.subAccountId).toBe(h.world.subAccount('Birch').id);
    expect(copied.bindings.every((b) => b.value === null)).toBe(true);
    expect(code(await rest(h, OWNER, 'Birch').call('workflows.publish', { id: copied.id }))).toBe('invalid_input');
  });
});

describe('reach', () => {
  it("staff of another Sub-account or Account find nothing of a workflow, its versions, exports, Enrollments or steps, and change nothing", async () => {
    await otherTenantsSeeNothing(h);
  });

  it("a Record of another Sub-account cannot be enrolled, and another Sub-account's workflow cannot be enrolled in", async () => {
    const wf = await live(h, manual([note()]));
    const birchContact = await record(h, 'Birch');
    expect(code(await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [birchContact] }))).toBe('not_found');
    const birchWf = await live(h, manual([note()]), rest(h, OWNER, 'Birch'));
    expect(code(await owner().call('workflows.enrol', { workflowId: birchWf.id, recordIds: [await record(h)] }))).toBe('not_found');
    expect(await enrollmentRows(h, wf.id, birchContact)).toEqual([]);
  });

  it('a stored credential secret never shows, through any read, export, version, Activity log line or event', async () => {
    await credentialSecretNeverShown(h);
  });

  it("a Sub-account User cannot copy a workflow into a Sub-account outside their reach", async () => {
    const wf = await draft(h, manual([note()]));
    const out = await rest(h, 'Sam', null).call('workflows.copy', { id: wf.id, toSubAccountId: h.world.subAccount('Birch').id });
    expect(out.ok, said(out)).toBe(false);
    const { rows } = await h.pools.admin.query('SELECT 1 FROM workflows WHERE sub_account_id = $1 AND name = $2', [h.world.subAccount('Birch').id, `${wf.name} (copy)`]);
    expect(rows).toEqual([]);
  });
});

describe('versions', () => {
  it('regression: workflows.rollback needs only edit in Workflows, so a User who may not publish makes an earlier version live', async () => {
    const wf = await twoVersions([note('First')]);
    await asRole(h, 'Kim', NO_PUBLISH, async () => {
      const out = await kim(h).call('workflows.rollback', { workflowId: wf.id, number: 1 });
      expect(code(out), said(out)).toBe('forbidden');
    });
    expect((await read(h, wf.id)).liveVersion).toBe(2);
  });

  it("regression: workflows.rollback skips the publisher's step rights, so a Role without delete in Contacts makes live a version that deletes Records, as its publisher", async () => {
    const wf = await twoVersions([{ id: key('del'), kind: 'delete', next: null }]);
    await asRole(h, 'Kim', NO_CONTACT_DELETE, async () => {
      const out = await kim(h).call('workflows.rollback', { workflowId: wf.id, number: 1 });
      expect(code(out), said(out)).toBe('forbidden');
    });
    expect((await read(h, wf.id)).liveVersion).toBe(2);
  });

  it('regression: workflows.rollback skips the publish checks, so a version whose goal tag was deleted since goes live again', async () => {
    const tagName = `goal-${key('t')}`;
    const made = ok<{ id: string }>(await owner().call('tags.create', { name: tagName }), 'making the tag');
    const wf = await twoVersions([{ id: key('goal'), kind: 'goal', condition: { tag: tagName }, whenUnmet: 'wait', next: null }]);
    ok(await owner().call('tags.delete', { id: made.id }), 'deleting the tag');
    await setDraft(owner(), wf.id, manual([{ id: key('goal'), kind: 'goal', condition: { tag: tagName }, whenUnmet: 'wait', next: null }]));
    expect(code(await owner().call('workflows.publish', { id: wf.id })), 'publish refuses the deleted tag').toBe('invalid_input');
    const out = await owner().call('workflows.rollback', { workflowId: wf.id, number: 1 });
    expect(code(out), said(out)).toBe('invalid_input');
  });

  it('a rollback adds a version copying the old one, and undoing it adds another; versions only grow', async () => {
    const wf = await twoVersions([note('First')]);
    const back = ok<{ version: { number: number; kind: string; copiedFrom: number } }>(await owner().call('workflows.rollback', { workflowId: wf.id, number: 1 }), 'rolling back');
    expect(back.version).toMatchObject({ number: 3, kind: 'rollback', copiedFrom: 1 });
    ok(await undo(owner(), await entryOf(h, 'workflows.rollback', wf.id)), 'undoing the rollback');
    const list = await versions(h, wf.id);
    expect(list.versions.map((v) => [v.number, v.kind])).toEqual([[4, 'undo'], [3, 'rollback'], [2, 'publish'], [1, 'publish']]);
    expect(list.live).toBe(4);
  });

  it('regression: undoing a publish moves the live version back to the one before without a new version, so the history does not say it went live again', async () => {
    const wf = await twoVersions([note('First')]);
    ok(await undo(owner(), await entryOf(h, 'workflows.publish', wf.id)), 'undoing the second publish');
    const list = await versions(h, wf.id);
    expect(list.versions[0]).toMatchObject({ number: 3, kind: 'undo', copiedFrom: 1 });
    expect(list.live).toBe(3);
  });

  it('restoring a version into the draft never changes the live version', async () => {
    const wf = await twoVersions([note('First')]);
    ok(await owner().call('workflows.versions.restore', { workflowId: wf.id, number: 1, confirm: true }), 'restoring');
    const after = await read(h, wf.id);
    expect(after.liveVersion).toBe(2);
    expect((await versions(h, wf.id)).versions).toHaveLength(2);
  });

  it("regression: activity-log.undo puts back a workflow line for a User with no right in Workflows: undoing the Owner's unpublish makes the workflow live again", async () => {
    const wf = await live(h, manual([note()]));
    ok(await owner().call('workflows.unpublish', { id: wf.id }), 'unpublishing');
    const entry = await entryOf(h, 'workflows.unpublish', wf.id);
    await asRole(h, 'Kim', NO_WORKFLOWS, async () => {
      expect(code(await kim(h).call('workflows.get', { id: wf.id })), 'Kim may not even read workflows').toBe('forbidden');
      const out = await undo(kim(h), entry);
      expect(code(out), said(out)).toBe('forbidden');
    });
    expect((await read(h, wf.id)).status).toBe('unpublished');
  });

  it('regression: activity-log.undo of a publish, by a User who may not publish, makes the version before live again', async () => {
    const wf = await twoVersions([note('First')]);
    const entry = await entryOf(h, 'workflows.publish', wf.id);
    await asRole(h, 'Kim', NO_PUBLISH, async () => {
      const out = await undo(kim(h), entry);
      expect(code(out), said(out)).toBe('forbidden');
    });
    expect((await read(h, wf.id)).liveVersion).toBe(2);
  });
});

describe('bulk', () => {
  it('regression: workflows.bulk publishes with only edit in Workflows, so a User who may not publish makes a draft live', async () => {
    const wf = await draft(h, manual([note()]));
    await asRole(h, 'Kim', NO_PUBLISH, async () => {
      const out = await kim(h).call('workflows.bulk', { ids: [wf.id], action: 'publish' });
      expect(out.ok && (out.data as { results: { ok: boolean }[] }).results.some((r) => r.ok), said(out)).toBe(false);
    });
    expect((await read(h, wf.id)).liveVersion).toBeNull();
  });

  it("regression: workflows.bulk publishes for an internal assistant with no person's approval, which workflows.publish asks for", async () => {
    const agent = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const one = await draft(h, manual([note()]));
    expect(code(await agent.call('workflows.publish', { id: one.id })), 'a single publish waits for a person').toBe('approval_required');
    const out = await agent.call('workflows.bulk', { ids: [one.id], action: 'publish' });
    expect(code(out), said(out)).toBe('approval_required');
    expect((await read(h, one.id)).liveVersion).toBeNull();
  });

  it('regression: workflows.bulk deletes with only edit in Workflows, which workflows.delete refuses', async () => {
    const wf = await draft(h, manual([note()]));
    await asRole(h, 'Kim', EDIT_ONLY, async () => {
      expect(code(await kim(h).call('workflows.delete', { id: wf.id })), 'a single delete needs delete').toBe('forbidden');
      const out = await kim(h).call('workflows.bulk', { ids: [wf.id], action: 'delete' });
      expect(out.ok && (out.data as { results: { ok: boolean }[] }).results.some((r) => r.ok), said(out)).toBe(false);
    });
    expect((await read(h, wf.id)).deletedAt).toBeNull();
  });

  it("workflows.bulk finds nothing of another Sub-account's workflows", async () => {
    const birch = await live(h, manual([note()]), rest(h, OWNER, 'Birch'));
    for (const action of ['pause', 'publish', 'delete'] as const) {
      const out = await owner().call('workflows.bulk', { ids: [birch.id], action });
      expect(out.ok, said(out)).toBe(false);
    }
    const after = await read(h, birch.id, 'Birch');
    expect([after.status, after.deletedAt]).toEqual(['published', null]);
  });
});

describe('Enrollments', () => {
  it('four enrolments of one Record at once leave one Enrollment', async () => {
    await enrolOnceUnderRace(h);
  });

  it('undoing an enrolment after a step ran is refused', async () => {
    await enrolUndoAfterStepsRefused(h);
  });

  it('undoing an enrolment no step ran for hides it, and the Record can enrol again', async () => {
    const wf = await live(h, manual([note()]));
    const contact = await record(h);
    const e = await enrol(h, wf.id, contact);
    ok(await undo(owner(), await entryOf(h, 'workflows.enrol', e.id)), 'undoing the enrolment');
    expect(await enrollmentRows(h, wf.id, contact)).toEqual([]);
    expect(code(await owner().call('workflows.enrollments.get', { id: e.id }))).toBe('not_found');
    await enrol(h, wf.id, contact);
  });

  it('a removed Enrollment stays ended: undoing the removal is refused, and no step runs again', async () => {
    const wf = await live(h, manual([note()]));
    const contact = await record(h);
    const e = await enrol(h, wf.id, contact);
    ok(await owner().call('workflows.enrollments.remove', { ids: [e.id] }), 'removing');
    const out = await undo(owner(), await entryOf(h, 'workflows.enrollments.remove', e.id));
    expect(out.ok, said(out)).toBe(false);
    expect((await enrollmentRows(h, wf.id, contact)).map((r) => r.status)).toEqual(['ended']);
  });

  it('an "assigned to me only" User cannot enrol, read or remove a Record they may not see', async () => {
    const wf = await live(h, manual([note()]));
    const hidden = await record(h);
    const e = await enrol(h, wf.id, hidden);
    await asRole(h, 'Kim', { ...role(), onlyAssigned: true }, async () => {
      expect(code(await kim(h).call('workflows.enrol', { workflowId: wf.id, recordIds: [await record(h)] }))).toBe('not_found');
      expect(code(await kim(h).call('workflows.enrollments.get', { id: e.id }))).toBe('not_found');
      expect(code(await kim(h).call('workflows.enrollments.remove', { ids: [e.id] }))).not.toBe('ok');
      const listed = await kim(h).call('workflows.enrollments.list', { workflowId: wf.id });
      expect(JSON.stringify(listed)).not.toContain(e.id);
      const logs = await kim(h).call('workflows.logs.list', { workflowId: wf.id });
      expect(JSON.stringify(logs)).not.toContain(e.id);
    });
    expect((await enrollmentRows(h, wf.id, hidden)).map((r) => r.status)).toEqual(['active']);
  });
});

describe('inbound webhooks', () => {
  it('a rotated address is gone, a copy answers on its own address, and a viewer never sees one', async () => {
    await rotateRetiresOldAddress(h);
  });
});

describe('approval steps', () => {
  it('only a named approver decides, in its own Sub-account, once, never an assistant, and a decision cannot be undone', async () => {
    await onlyNamedApproverDecides(h);
  });
});

describe('races', () => {
  it('two patches of one step from one revision: one wins, the other is refused', async () => {
    await concurrentPatchRefused(h);
  });

  it('publish and discard at once leave the draft and the live version alike', async () => {
    await publishWhileDiscard(h);
  });

  it('two publishes at once make versions 1 and 2', async () => {
    await twoPublishesNumbered(h);
  });

  it('a rollback and a publish at once leave one live version and numbered versions', async () => {
    const wf = await twoVersions([note('First')]);
    await setDraft(owner(), wf.id, manual([note('Third')]));
    const outs = await Promise.all([owner().call('workflows.rollback', { workflowId: wf.id, number: 1 }), rest(h, 'Acme Admin').call('workflows.publish', { id: wf.id })]);
    expect(outs.every((o) => o.ok), outs.map(said).join(' | ')).toBe(true);
    const list = await versions(h, wf.id);
    expect(list.versions.map((v) => v.number)).toEqual([4, 3, 2, 1]);
    expect(list.live).toBe(4);
  });
});
