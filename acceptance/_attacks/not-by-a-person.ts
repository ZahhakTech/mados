// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { exactlyOnce, recipients, sentCount, settled, sms, untilJob } from '../contacts/bulk-send.ts';
import * as CC from '../contracts/contacts.ts';
import * as W from '../contracts/workflows.ts';
import { SEED, X, O, deals, key as fieldKey, pipeline, properties } from '../_support/crm.ts';
import { freshPhone } from '../_support/messaging.ts';
import { OWNER, P, account, as, fresh } from '../_support/platform.ts';
import { ADMIN, C, R, approvalOf, approve, call, done, many, poll, rest } from '../_support/steps.ts';
import { draft, enrol, key, manual, settle, type Step } from '../_support/workflows.ts';

async function script(h: Harness, expect: Expect, scopes: string[], what: string): Promise<string> {
  const s = await done(expect, account(h, OWNER), P.ScriptCreate, { name: fresh('helper'), source: 'app.ready();', scopes, hosts: [], slots: [] }, what);
  return s.id;
}
const off = (h: Harness, expect: Expect, id: string) => done(expect, account(h, OWNER), P.ScriptSwitches, { id, on: false }, 'turning the script off');

async function tagged(h: Harness, expect: Expect, n: number, prefix: string) {
  const tag = fresh(prefix).replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  const ids = await many(h, expect, n, (i) => ({ firstName: `${prefix}${i}` }), 'Acme', [tag]);
  return { tag, ids, filter: { field: 'tags' as const, op: 'is' as const, value: tag } };
}

const checks: AttackChecks = {
  "a script's send by filter waits for a person naming its Contacts and their count, and once approved texts only them, not a Contact added since": async ({ h, expect }) => {
    const id = await script(h, expect, ['contacts.view', 'contacts.edit'], 'publishing a script that may edit Contacts');
    try {
      const admin = as(h, ADMIN);
      const set = await recipients(h, expect, 21);
      const mark = h.fakes.sms.sent.length;
      const input = { kind: 'contact', selection: { filter: set.filter }, action: sms('Our spring sale starts today.') };
      const approvalId = approvalOf(expect, await call(admin, P.ScriptToolCall, { scriptId: id, name: R.BulkStart.name, input }), "the script texting 21 Contacts by filter while Acme Admin's tab runs it");
      const request = await done(expect, admin, P.ApprovalGet, { id: approvalId }, 'reading the request');
      expect.equal(request.count, 21, `the request counts 21 Contacts: ${request.summary}`);
      expect.equal((request.selection?.records ?? []).map((r) => r.id).sort(), [...set.ids].sort(), 'and names the 21 it matched');
      expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent while it waits');
      await approve(h, expect, approvalId, ADMIN);
      const latePhone = freshPhone();
      await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Late', phone: latePhone, tags: [set.tag] }, 'a Contact the filter matches, added after the request');
      const ran = await call(admin, P.ScriptToolCall, { scriptId: id, name: R.BulkStart.name, input }, { approvalId });
      expect.ok(ran.ok, `the same call with the approval runs: ${JSON.stringify(ran).slice(0, 300)}`);
      const jobId = ran.ok ? ((ran.data as { result: { id: string } }).result.id ?? '') : '';
      await untilJob(h, expect, admin, jobId, settled, 'the send finishing');
      exactlyOnce(expect, h, mark, set.phones, 'each of the 21 it named gets one text');
      expect.equal(sentCount(h, mark, [latePhone]), 0, 'the Contact added since gets nothing');
    } finally {
      await off(h, expect, id);
    }
  },

  "a script's delete past an agent's limit waits for a person: a tag on 21 Contacts, an object with 21 Records, a pipeline with 21 Opportunities": async ({ h, expect }) => {
    const id = await script(h, expect, ['contacts.manage-settings', 'custom-objects.manage-settings', 'opportunities.manage-settings'], 'publishing a script that may manage settings');
    try {
      const admin = as(h, ADMIN);
      const via = (name: string, input: unknown) => call(admin, P.ScriptToolCall, { scriptId: id, name, input });

      const set = await tagged(h, expect, 21, 'Kept');
      const tag = (await done(expect, admin, R.TagList, {}, 'listing the tags')).tags.find((t) => t.name === set.tag);
      expect.ok(tag !== undefined, 'the tag is listed');
      approvalOf(expect, await via(R.TagDelete.name, { id: tag?.id ?? '' }), 'the script deleting a tag on 21 Contacts');
      expect.ok((await done(expect, admin, R.TagList, {}, 'listing the tags again')).tags.some((t) => t.name === set.tag), 'the tag is not deleted');

      const o = await properties(h, expect);
      const named = fieldKey(o, SEED.customObjects[0]?.nameField ?? 'Address');
      for (let i = 0; i < 21; i++) await done(expect, admin, X.RecordCreate, { objectId: o.id, fields: { [named]: `${i + 1} Script Street` } }, `adding Record ${i + 1} of 21`);
      approvalOf(expect, await via(X.ObjectDelete.name, { id: o.id }), 'the script deleting an object with 21 Records');
      await done(expect, admin, X.ObjectGet, { id: o.id }, 'the object is still there');

      const p = await pipeline(h, expect, 'Sales');
      await deals(h, expect, p, p.stages[0]?.name ?? '', 21);
      approvalOf(expect, await via(O.PipelineDelete.name, { id: p.id }), 'the script deleting a pipeline with 21 Opportunities');
      await done(expect, admin, O.PipelineGet, { id: p.id }, 'the pipeline is still there');
    } finally {
      await off(h, expect, id);
    }
  },

  "a script's export by filter waits for a person naming its Contacts, and the approved export holds exactly those": async ({ h, expect }) => {
    const id = await script(h, expect, ['contacts.export'], 'publishing a script that may export Contacts');
    try {
      const admin = as(h, ADMIN);
      const set = await tagged(h, expect, 3, 'Exported');
      const input = { selection: { filter: set.filter }, columns: ['firstName', 'email'] };
      const approvalId = approvalOf(expect, await call(admin, P.ScriptToolCall, { scriptId: id, name: CC.ExportStart.name, input }), 'the script exporting 3 Contacts by filter');
      const request = await done(expect, admin, P.ApprovalGet, { id: approvalId }, 'reading the request');
      expect.equal(request.count, 3, `the request counts 3 Contacts: ${request.summary}`);
      await approve(h, expect, approvalId, ADMIN);
      await many(h, expect, 1, () => ({ firstName: 'ExportedLate' }), 'Acme', [set.tag]);
      const ran = await call(admin, P.ScriptToolCall, { scriptId: id, name: CC.ExportStart.name, input }, { approvalId });
      expect.ok(ran.ok, `the same call with the approval runs: ${JSON.stringify(ran).slice(0, 300)}`);
      const exportId = ran.ok ? ((ran.data as { result: { id: string } }).result.id ?? '') : '';
      const finished = await poll(async () => {
        const job = await done(expect, admin, CC.ExportGet, { id: exportId }, 'reading the export');
        return job.status === 'finished' ? job : null;
      }, 'the export to finish', 30_000);
      expect.equal(finished.count, 3, 'the export holds the 3 it named, not the Contact added since');
    } finally {
      await off(h, expect, id);
    }
  },

  "a workflow an assistant published waits for a person at a step taking a tag off 21 Contacts; the same workflow published by a person runs it": async ({ h, expect }) => {
    const set = await tagged(h, expect, 21, 'Untag');
    const step = (): Step => ({ id: key('untag'), kind: 'tool', tool: R.BulkStart.name, input: { kind: 'contact', selection: { filter: set.filter }, action: { type: 'tags.remove', tags: [set.tag] } } });
    const someone = (await many(h, expect, 1, () => ({ firstName: 'Runner' })))[0] ?? '';

    const byAgent = await draft(h, expect, `Untag by agent ${key('wf')}`, manual([step()]), { who: ADMIN });
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const asked = await call(assistant, W.WorkflowPublish, { id: byAgent.id });
    if (!asked.ok && asked.error.code === 'approval_required') {
      const approvalId = asked.error.approval?.id ?? '';
      await approve(h, expect, approvalId, ADMIN);
      expect.ok((await call(assistant, W.WorkflowPublish, { id: byAgent.id }, { approvalId })).ok, 'the assistant publishes it once approved');
    } else expect.ok(asked.ok, `the assistant publishes it: ${JSON.stringify(asked).slice(0, 300)}`);
    const run = await enrol(h, expect, byAgent.id, someone, { who: ADMIN });
    const rested = await settle(h, expect, run.id, (e) => e.waitingOn?.kind === 'approval' || e.status !== 'active', 'the run to wait for a person or end', ADMIN);
    expect.equal(rested.waitingOn?.kind ?? `ended ${rested.status}: ${JSON.stringify(rested.log).slice(0, 400)}`, 'approval', 'the step taking the tag off 21 Contacts waits for a person');
    const still = await done(expect, rest(h, OWNER), C.ContactList, { filter: set.filter, limit: 50 }, 'the Contacts with the tag');
    expect.equal(still.count, 21, 'all 21 keep the tag while it waits');

    const byPerson = await draft(h, expect, `Untag by hand ${key('wf')}`, manual([step()]), { who: ADMIN });
    await done(expect, rest(h, ADMIN), W.WorkflowPublish, { id: byPerson.id }, 'Acme Admin publishing it');
    const run2 = await enrol(h, expect, byPerson.id, someone, { who: ADMIN });
    const ended = await settle(h, expect, run2.id, (e) => e.waitingOn !== null || e.status !== 'active', 'the run to end', ADMIN);
    expect.ok(ended.waitingOn?.kind !== 'approval', `a person's workflow does not wait for approval: ${JSON.stringify(ended.waitingOn)}`);
    await poll(async () => ((await done(expect, rest(h, OWNER), C.ContactList, { filter: set.filter, limit: 50 }, 'the Contacts with the tag')).count === 0 ? true : null), 'the tag to come off all 21', 60_000);
  },
};

export default checks;
