// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import { holdJob } from '../../tests/src/hold.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, CO, HIDES_BUDGET, O, OWNER, R, T, VIEW_ONLY, X, approvalOf, approve, call, company, contactRights, deals, done, entries, field,
  fieldOn, forbidden, many, mentions, pipeline, properties, property, refused, rest, runBulk, task, unknownField, userId, waitJob, withRole,
} from '../_support/crm.ts';
import * as M from '../contracts/marketing.ts';
import { listedForApproval } from '../_support/platform.ts';
import { P as PAY, product } from '../_support/payments.ts';
import { SMS_TOOLS, W, addTag, draft, live, manual, smsFrom, wait } from '../workflows/helpers-build.ts';
import type { Filter } from '../contracts/shared.ts';
import { keptFromAgent, liveAgent } from './principals.ts';
import { BULK_TOOLS, recipients, sms } from '../contacts/bulk-send.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

interface Selected {
  ids: string[];
  tag: string;
  filter: Filter;
}

async function selected(h: Harness, expect: Expect, n: number, name: string, make: Parameters<typeof many>[3] = () => ({})): Promise<Selected> {
  const filter: Filter = { field: 'tags', op: 'is', value: name };
  const existing = await all(h, expect, filter);
  if (existing.length === n) return { ids: existing, tag: name, filter };
  if (existing.length) throw new Error(`the set ${name} holds ${existing.length} Contacts, not ${n}`);
  const ids = await many(h, expect, n, make, 'Acme', [name]);
  return { ids, tag: name, filter };
}

async function all(h: Harness, expect: Expect, filter: Filter, trash = false, who = OWNER): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, rest(h, who), C.ContactList, { filter, limit: 500, ...(trash ? { trash } : {}), ...(cursor ? { cursor } : {}) }, 'listing Contacts');
    ids.push(...page.contacts.map((c) => c.id));
    if (!page.cursor) return ids;
    cursor = page.cursor;
  }
}

const both = (set: Selected, condition: Filter): Filter => ({ all: [set.filter, condition] });

async function count(h: Harness, expect: Expect, filter: Filter, trash = false): Promise<number> {
  return (await done(expect, rest(h, OWNER), C.ContactList, { filter, limit: 1, ...(trash ? { trash } : {}) }, 'counting Contacts')).count;
}

async function oneEntry(h: Harness, expect: Expect, ids: readonly string[], what: string) {
  const last = (await entries(h, ids)).at(-1);
  const listed = new Set(last?.lines.map((l) => l.recordId));
  expect.ok(last !== undefined && ids.every((id) => listed.has(id)), `${what}: one Activity log entry lists them`);
  return last;
}

const tag = (tags: string[]) => ({ type: 'tags.add', tags }) as const;
const untag = (tags: string[]) => ({ type: 'tags.remove', tags }) as const;

async function assistantFor(h: Harness, who = 'Sam'): Promise<Driver> {
  return Promise.resolve(h.assistant(who, { subAccount: 'Acme' }).driver('mcp'));
}

async function enrolments(h: Harness, expect: Expect, workflowId: string): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, rest(h, OWNER), W.EnrollmentList, { workflowId, limit: 200, ...(cursor ? { cursor } : {}) }, 'listing Enrollments');
    for (const e of page.enrollments) if (!e.test) seen.set(e.record?.id ?? '', (seen.get(e.record?.id ?? '') ?? 0) + 1);
    if (!page.cursor) return seen;
    cursor = page.cursor;
  }
}

async function tagging(h: Harness, expect: Expect, name: string, tagName = 'enrolled') {
  return live(h, expect, name, manual([addTag(tagName)]));
}

async function companies(h: Harness, expect: Expect, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await company(h, expect, `Company ${i + 1}`)).id);
  return ids;
}

async function live_(ids: readonly string[], read: () => Promise<readonly { id: string }[]>): Promise<number> {
  const shown = new Set((await read()).map((r) => r.id));
  return ids.filter((id) => shown.has(id)).length;
}

const nextFriday = (): string => {
  const d = new Date();
  d.setUTCHours(17, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + (((5 - d.getUTCDay() + 7) % 7) || 7));
  return d.toISOString();
};

const LIST = ['contacts.list'];
const ENROL = ['workflows.create', 'workflows.publish', 'workflows.enrollments.list'];
const APPROVALS = ['approvals.get', 'approvals.decide'];

export const uses: BindingFile['uses'] = {
  'records.bulk.enrol.ac9': ['prospects.create', 'workflows.create', 'workflows.publish', 'approvals.get'],
  'records.bulk.delete.ac7': ['contacts.list', 'contacts.delete'],
  'records.bulk.select.ac1': [...LIST, 'contacts.create'],
  'records.bulk.select.ac2': [...LIST, 'records.followers.add', 'contacts.create'],
  'records.bulk.select.ac4': [...LIST, 'contacts.export.start', 'contacts.export.get', ...APPROVALS, 'contacts.create'],
  'records.bulk.tag.ac1': [...LIST, 'contacts.create'],
  'records.bulk.tag.ac2': [...LIST, 'contacts.create'],
  'records.bulk.tag.ac3': [...LIST, 'contacts.create', 'contacts.delete'],
  'records.bulk.tag.ac4': [...LIST, 'activity-log.undo', 'contacts.create'],
  'records.bulk.tag.ac5': [...LIST, 'approvals.get', 'contacts.create'],
  'records.bulk.tag.ac6': [...LIST, 'contacts.create'],
  'records.bulk.update.ac1': [...LIST, 'contacts.create'],
  'records.bulk.update.ac2': [...LIST, 'custom-fields.list', 'custom-fields.create', 'contacts.create'],
  'records.bulk.update.ac3': [...LIST, 'custom-fields.list', 'custom-fields.create', 'records.bulk.list', 'contacts.create'],
  'records.bulk.update.ac5': [...LIST, 'custom-fields.list', 'custom-fields.create', ...APPROVALS, 'contacts.create'],
  'records.bulk.update.ac6': [...LIST, 'activity-log.undo', 'contacts.create'],
  'records.bulk.update.ac7': [...LIST, 'pipelines.create', 'opportunities.create', 'opportunities.list', 'contacts.create'],
  'records.bulk.update.ac8': ['tasks.create', 'tasks.list'],
  'records.bulk.update.ac9': ['custom-fields.list', 'custom-fields.create', 'payments.products.create', 'payments.products.get'],
  'records.bulk.delete.ac9': ['companies.create', 'companies.list', 'approvals.get', 'approvals.list'],
  'records.bulk.delete.ac10': ['pipelines.create', 'opportunities.create', 'opportunities.list', 'approvals.get', 'approvals.list', 'contacts.create'],
  'records.bulk.delete.ac11': ['custom-objects.create', 'custom-objects.records.create', 'custom-objects.records.list', 'approvals.get', 'approvals.list'],
  'records.bulk.enrol.ac1': [...LIST, ...ENROL, 'contacts.create'],
  'records.bulk.enrol.ac2': [...LIST, ...ENROL, 'contacts.create'],
  'records.bulk.enrol.ac3': [...LIST, 'workflows.create', 'contacts.create'],
  'records.bulk.enrol.ac4': [...LIST, ...ENROL, 'contacts.create'],
  'records.bulk.enrol.ac5': [...LIST, ...ENROL, ...SMS_TOOLS, 'approvals.get', 'contacts.create'],
  'records.bulk.enrol.ac6': [...LIST, ...ENROL, 'records.bulk.cancel', 'contacts.create'],
  'records.bulk.enrol.ac7': [...ENROL, 'companies.create'],
  'records.bulk.enrol.ac8': [...ENROL, 'custom-objects.create', 'custom-objects.records.create'],
  'records.bulk.delete.ac1': [...LIST, 'contacts.create'],
  'records.bulk.delete.ac2': [...LIST, 'contacts.create'],
  'records.bulk.delete.ac3': [...LIST, 'approvals.decide', 'contacts.create'],
  'records.bulk.delete.ac4': [...LIST, 'approvals.decide', 'contacts.create'],
  'records.bulk.delete.ac5': [...LIST, 'contacts.create'],
  'records.bulk.delete.ac6': [...LIST, 'approvals.decide', 'contacts.create'],
  'records.bulk.delete.ac8': [...LIST, 'activity-log.undo', 'contacts.create'],
  'records.bulk.results.ac1': [...LIST, 'contacts.create'],
  'records.bulk.results.ac2': [...LIST, 'contacts.create'],
  'records.bulk.results.ac3': [...LIST, 'records.owner.set', 'contacts.create'],
  'records.bulk.results.ac4': [...LIST, 'records.bulk.list', 'contacts.create'],
  'records.bulk.results.ac5': [...BULK_TOOLS, 'activity-log.undo'],
  'records.bulk.results.ac6': [...LIST, 'contacts.create', 'contacts.export.get'],
  'records.bulk.select.ac3': ['contacts.create', 'contacts.list'],
  'records.bulk.update.ac4': [...ASK_TOOLS, ...LIST, 'custom-fields.list', 'custom-fields.create', 'contacts.create'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'records.bulk.delete.ac7': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, "counting Acme's Contacts")).count;
    const someone = (await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'one of them')).contacts[0];
    const agent = liveAgent(h, ['records.bulk.start', 'contacts.delete', 'contacts.list']);
    keptFromAgent(expect, await call(agent.driver, R.BulkStart, { kind: 'contact', selection: { filter: { field: 'firstName', op: 'not_empty' } }, action: { type: 'delete' } }), [], 'the Live AI agent deleting Contacts in bulk');
    if (someone) keptFromAgent(expect, await call(agent.driver, C.ContactDelete, { id: someone.id }), [], 'the Live AI agent deleting one Contact');
    expect.equal((await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting them again')).count, before, 'nothing changes');
  },
  'records.bulk.select.ac1': async ({ h, expect }) => {
    const set = await selected(h, expect, 1234, 'set-1234');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const preview = await done(expect, d, R.BulkPreview, { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar']) }, `previewing over ${d.surface}`);
      expect.equal(preview.count, 1234, 'the preview says 1,234 Contacts');
    }
  },
  'records.bulk.select.ac2': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    const set = await selected(h, expect, 50, 'set-50-kim', (i) => (i < 4 ? { ownerId: kim } : {}));
    for (const id of set.ids.slice(4, 6)) await done(expect, rest(h, OWNER), R.FollowersAdd, { recordId: id, userIds: [kim] }, 'Kim follows two more');
    await withRole(h, 'Kim', 'assigned', async () => {
      const preview = await done(expect, rest(h, 'Kim'), R.BulkPreview, { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar']) }, 'selecting all matching');
      expect.equal(preview.count, 6, 'the preview says 6 Contacts');
    });
  },
  'records.bulk.select.ac3': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, R.BulkStart, { kind: 'contact', selection: { ids: [] }, action: tag(['webinar']) }), 'invalid_input', `starting with nothing selected over ${d.surface}`, 'selection');
      mentions(expect, message, ['selected'], 'the error says no Contacts are selected');
    }
  },
  'records.bulk.select.ac4': async ({ h, expect }) => {
    const set = await selected(h, expect, 1234, 'set-1234');
    const assistant = await assistantFor(h);
    const input = { selection: { filter: set.filter }, columns: ['firstName', 'email'] };
    const approvalId = approvalOf(expect, await call(assistant, C.ExportStart, input), 'asking to export all matching');
    await many(h, expect, 10, () => ({}), 'Acme', [set.tag]);
    await approve(h, expect, approvalId);
    const job = expect.done<{ id: string }>(await call(assistant, C.ExportStart, input, { approvalId }), 'the approved export');
    const finished = await poll(expect, assistant, job.id);
    expect.equal(finished.count, 1234, 'the approved export holds the original 1,234 Contacts');
  },
  'records.bulk.tag.ac1': async ({ h, expect }) => {
    const set = await selected(h, expect, 5000, 'set-5000');
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar']) }, "adding 'webinar'");
    expect.equal([job.status, job.done], ['finished', 5000], 'all 5,000 get the tag through a background job');
    expect.equal(await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'webinar' })), 5000, 'all 5,000 carry it');
    await oneEntry(h, expect, set.ids, 'the bulk tag');
  },
  'records.bulk.tag.ac2': async ({ h, expect }) => {
    const set = await selected(h, expect, 5000, 'set-5000');
    const before = await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'webinar-2' }));
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar-2']) }), `over ${d.surface}`);
    });
    expect.equal(await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'webinar-2' })), before, 'no Contact changes');
  },
  'records.bulk.tag.ac3': async ({ h, expect }) => {
    const set = await selected(h, expect, 5000, 'set-5000-deleted');
    const held = await holdJob(h, 'records.bulk', h.world.subAccount('Acme').id);
    let jobId = '';
    try {
      const job = await done(expect, rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar-3']) }, "Sam adding 'webinar-3' to the 5,000");
      jobId = job.id;
      expect.equal(job.total, 5000, 'the job holds all 5,000');
      expect.equal(await held.held(), 1, 'the job waits before its first batch (tests/src/hold.ts holds it there)');
      for (const id of set.ids.slice(-2)) await done(expect, rest(h, ADMIN), C.ContactDelete, { id }, 'another User deleting one of them while the job runs');
    } finally {
      await held.release();
    }
    const finished = await waitJob(expect, rest(h, 'Sam'), jobId);
    expect.equal([finished.done, finished.skipped], [4998, 2], 'the results show 4,998 done and 2 skipped');
    const skipped = (finished.results ?? []).filter((r) => r.outcome === 'skipped');
    expect.equal(skipped.map((r) => r.recordId).sort(), set.ids.slice(-2).sort(), 'the two skipped are the deleted ones');
    expect.ok(skipped.every((r) => /delet|trash/i.test(r.reason ?? '')), `each skipped as deleted: ${JSON.stringify(skipped.map((r) => r.reason))}`);
  },
  'records.bulk.tag.ac4': async ({ h, expect }) => {
    const set = await selected(h, expect, 5000, 'set-5000-undo');
    const sam = rest(h, 'Sam');
    await runBulk(expect, sam, { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar']) }, "adding 'webinar'");
    const entry = await oneEntry(h, expect, set.ids, 'the bulk tag');
    await done(expect, sam, R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing');
    expect.equal(await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'webinar' })), 0, 'the tag is removed from all 5,000 in one step');
  },
  'records.bulk.tag.ac5': async ({ h, expect }) => {
    const set = await selected(h, expect, 500, 'set-500-vip');
    await runBulk(expect, rest(h, OWNER), { kind: 'contact', selection: { filter: set.filter }, action: tag(['vip']) }, "tagging them 'vip'");
    const assistant = await assistantFor(h);
    const added = await done(expect, assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: tag(['webinar']) }, "the assistant adds 'webinar'");
    await waitJob(expect, assistant, added.id);
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: untag(['vip']) }), "the assistant removes 'vip'");
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the removal waits for a person');
    expect.equal(await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'vip' })), 500, "all 500 keep 'vip' meanwhile");
  },
  'records.bulk.tag.ac6': async ({ h, expect }) => {
    const set = await selected(h, expect, 20, 'set-20-vip');
    await runBulk(expect, rest(h, OWNER), { kind: 'contact', selection: { filter: set.filter }, action: tag(['vip']) }, "tagging them 'vip'");
    const assistant = await assistantFor(h);
    const job = await done(expect, assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: untag(['vip']) }, "the assistant removes 'vip' from 20");
    await waitJob(expect, assistant, job.id);
    expect.equal(await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'vip' })), 0, 'it runs without approval');
  },
  'records.bulk.update.ac1': async ({ h, expect }) => {
    const set = await selected(h, expect, 300, 'set-300-owner');
    await runBulk(expect, rest(h, 'Sam'), { kind: 'contact', selection: { filter: set.filter }, action: { type: 'update', field: 'ownerId', value: userId(h, 'Kim') } }, 'setting the owner to Kim');
    expect.equal(await count(h, expect, both(set, { field: 'ownerId', op: 'is', value: userId(h, 'Kim') })), 300, 'Kim owns all 300');
    await oneEntry(h, expect, set.ids, 'the owner change');
  },
  'records.bulk.update.ac2': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const set = await selected(h, expect, 300, 'set-300-budget');
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'update', field: 'budget', value: 10 } }), 'action.field', 'setting Budget through REST');
    });
    expect.equal(await count(h, expect, both(set, { field: 'budget', op: 'not_empty' })), 0, 'nothing changes');
  },
  'records.bulk.update.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const set = await selected(h, expect, 300, 'set-300-budget');
    const jobs = (await done(expect, rest(h, 'Sam'), R.BulkList, {}, 'listing bulk jobs')).jobs.length;
    refused(expect, await call(rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'update', field: 'budget', value: 'abc' } }), 'invalid_input', "setting Budget to 'abc'", 'action.value');
    expect.equal((await done(expect, rest(h, 'Sam'), R.BulkList, {}, 'listing bulk jobs')).jobs.length, jobs, 'refused before the job starts');
    expect.equal(await count(h, expect, both(set, { field: 'budget', op: 'not_empty' })), 0, 'nothing changes');
  },
  'records.bulk.update.ac5': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const set = await selected(h, expect, 50, 'set-50-budget', (i) => ({ fields: { budget: 100 + i } }));
    const assistant = await assistantFor(h);
    const input = { kind: 'contact', selection: { filter: set.filter }, action: { type: 'update', field: 'budget', value: null } } as const;
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, input), 'asking to clear Budget on 50');
    await approve(h, expect, approvalId);
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      forbidden(expect, await call(assistant, R.BulkStart, input, { approvalId }), 'the job at run time, after Sam lost edit');
    });
    expect.equal(await count(h, expect, both(set, { field: 'budget', op: 'not_empty' })), 50, 'nothing changes');
  },
  'records.bulk.update.ac6': async ({ h, expect }) => {
    const set = await selected(h, expect, 300, 'set-300-undo', () => ({ ownerId: userId(h, 'Sam') }));
    const sam = rest(h, 'Sam');
    await runBulk(expect, sam, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'update', field: 'ownerId', value: userId(h, 'Kim') } }, 'setting the owner to Kim');
    const entry = await oneEntry(h, expect, set.ids, 'the owner change');
    await done(expect, sam, R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing');
    expect.equal(await count(h, expect, both(set, { field: 'ownerId', op: 'is', value: userId(h, 'Sam') })), 300, 'every Contact returns to its old owner in one step');
  },
  'records.bulk.update.ac7': async ({ h, expect }) => {
    const sales = await pipeline(h, expect, 'Sales');
    const open = await deals(h, expect, sales, sales.stages[0]?.name ?? '', 40);
    const ids = open.map((o) => o.id);
    const sam = rest(h, 'Sam');
    const job = await runBulk(expect, sam, { kind: 'opportunity', selection: { ids }, action: { type: 'update', field: 'ownerId', value: userId(h, 'Kim') } }, 'setting the owner of 40 to Kim');
    expect.equal([job.status, job.done], ['finished', 40], 'one bulk job sets all 40');
    const shown = await done(expect, rest(h, OWNER), O.OpportunityList, { pipelineId: sales.id, filter: { field: 'ownerId', op: 'is', value: userId(h, 'Kim') }, limit: 500 }, 'reading the board');
    expect.equal(ids.filter((id) => shown.opportunities.some((o) => o.id === id)).length, 40, 'all 40 show Kim as owner');
    await oneEntry(h, expect, ids, 'the owner change');
  },
  'records.bulk.update.ac9': async ({ h, expect }) => {
    const material = await fieldOn(h, expect, 'product', 'Material');
    const made = [];
    for (let i = 0; i < 30; i++) made.push(await product(h, expect, { name: `Tee ${i + 1}`, monthly: null }));
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: 'product', selection: { ids: made.map((p) => p.id) }, action: { type: 'update', field: material.key, value: 'cotton' } }, "setting 'Material' to 'cotton' on 30 products");
    expect.equal([job.status, job.done], ['finished', 30], 'one bulk job sets all 30');
    for (const p of made) {
      const now = await done(expect, rest(h, 'Sam'), PAY.ProductGet, { id: p.id }, `reading ${p.name}`);
      expect.equal(now.fields[material.key], 'cotton', `${p.name} shows 'cotton'`);
      expect.equal(now.prices, p.prices, `and ${p.name}'s prices are unchanged`);
    }
  },
  'records.bulk.update.ac8': async ({ h, expect }) => {
    const assignees = [userId(h, 'Sam'), userId(h, 'Kim')];
    const made: string[] = [];
    for (let i = 0; i < 30; i++) made.push((await task(h, expect, `Follow up ${i + 1}`, { assigneeIds: [assignees[i % 2] ?? ''] })).id);
    const friday = nextFriday();
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: 'task', selection: { ids: made }, action: { type: 'update', field: 'dueAt', value: friday } }, 'setting the due date of 30 Tasks');
    expect.equal([job.status, job.done], ['finished', 30], 'one bulk job sets all 30');
    for (const who of ['Sam', 'Kim']) {
      const theirs = await done(expect, rest(h, who), T.TaskList, { assigneeId: userId(h, who), limit: 200 }, `reading ${who}'s Tasks`);
      const mine = theirs.tasks.filter((t) => made.includes(t.id));
      expect.equal(mine.length, 15, `${who}'s Tasks list his 15`);
      expect.ok(mine.every((t) => t.dueAt !== null && new Date(t.dueAt).getTime() === new Date(friday).getTime()), `${who}'s Tasks show the new date, got ${JSON.stringify(mine.map((t) => t.dueAt))}`);
    }
  },
  'records.bulk.delete.ac1': async ({ h, expect }) => {
    const set = await selected(h, expect, 500, 'set-500-delete');
    await runBulk(expect, rest(h, 'Sam'), { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } }, 'deleting 500');
    expect.equal((await all(h, expect, set.filter, true)).length, 500, 'all 500 move to the trash');
    expect.equal(await count(h, expect, set.filter), 0, 'none is live');
    await oneEntry(h, expect, set.ids, 'the delete');
  },
  'records.bulk.delete.ac2': async ({ h, expect }) => {
    const set = await selected(h, expect, 500, 'set-500-keep');
    await withRole(h, 'Kim', { rights: contactRights(['delete']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } }), `over ${d.surface}`);
    });
    expect.equal(await count(h, expect, set.filter), 500, 'nothing changes');
  },
  'records.bulk.delete.ac3': async ({ h, expect }) => {
    const set = await selected(h, expect, 21, 'set-21-a');
    const assistant = await assistantFor(h);
    const input = { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } } as const;
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, input), 'deleting 21');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the request waits');
    expect.equal(await count(h, expect, set.filter), 21, 'nothing is deleted while it waits');
    await approve(h, expect, approvalId);
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'approved', 'the Admin approved');
    const started = expect.done<{ id: string }>(await call(assistant, R.BulkStart, input, { approvalId }), 'the approved delete');
    await waitJob(expect, assistant, started.id);
    expect.equal(await count(h, expect, set.filter), 0, 'all 21 are deleted');
  },
  'records.bulk.delete.ac4': async ({ h, expect }) => {
    const set = await selected(h, expect, 21, 'set-21-b');
    const assistant = await assistantFor(h);
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } }), 'deleting 21');
    forbidden(expect, await call(assistant, R.ApprovalDecide, { id: approvalId, decision: 'approve' }), 'approving its own request');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the request stays waiting');
  },
  'records.bulk.delete.ac5': async ({ h, expect }) => {
    const set = await selected(h, expect, 20, 'set-20-delete');
    const assistant = await assistantFor(h);
    const job = await done(expect, assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } }, 'deleting 20');
    await waitJob(expect, assistant, job.id);
    expect.equal(await count(h, expect, set.filter), 0, 'they are deleted without approval');
  },
  'records.bulk.delete.ac6': async ({ h, expect }) => {
    const set = await selected(h, expect, 21, 'set-21-c');
    const assistant = await assistantFor(h);
    const input = { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } } as const;
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, input), 'deleting 21');
    await approve(h, expect, approvalId);
    await withRole(h, 'Sam', { rights: contactRights(['delete']) }, async () => {
      forbidden(expect, await call(assistant, R.BulkStart, input, { approvalId }), 'the job at run time, after Sam lost delete');
    });
    expect.equal(await count(h, expect, set.filter), 21, 'nothing is deleted');
  },
  'records.bulk.delete.ac8': async ({ h, expect }) => {
    const set = await selected(h, expect, 500, 'set-500-undo');
    const sam = rest(h, 'Sam');
    await runBulk(expect, sam, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'delete' } }, 'deleting 500');
    const entry = await oneEntry(h, expect, set.ids, 'the delete');
    await done(expect, sam, R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing');
    expect.equal(await count(h, expect, set.filter), 500, 'all 500 are back in one step');
  },
  'records.bulk.delete.ac9': async ({ h, expect }) => {
    const ids = await companies(h, expect, 30);
    const doomed = ids.slice(0, 21);
    const assistant = await assistantFor(h);
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'company', selection: { ids: doomed }, action: { type: 'delete' } }), 'the assistant deletes 21 Companies');
    await listedForApproval(h, expect, approvalId);
    const left = await live_(doomed, async () => (await done(expect, rest(h, OWNER), CO.CompanyList, { limit: 500 }, 'listing Companies')).companies);
    expect.equal(left, 21, 'all 21 stay until someone approves');
  },
  'records.bulk.delete.ac10': async ({ h, expect }) => {
    const sales = await pipeline(h, expect, 'Sales');
    const ids = (await deals(h, expect, sales, sales.stages[0]?.name ?? '', 30)).map((o) => o.id);
    const doomed = ids.slice(0, 21);
    const assistant = await assistantFor(h);
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'opportunity', selection: { ids: doomed }, action: { type: 'delete' } }), 'the assistant deletes 21 Opportunities');
    await listedForApproval(h, expect, approvalId);
    const left = await live_(doomed, async () => (await done(expect, rest(h, OWNER), O.OpportunityList, { pipelineId: sales.id, limit: 500 }, "reading 'Sales'")).opportunities);
    expect.equal(left, 21, 'all 21 stay until someone approves');
  },
  'records.bulk.delete.ac11': async ({ h, expect }) => {
    const props = await properties(h, expect);
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push((await property(h, expect, props, `${i + 1} Rue Royale`)).id);
    const doomed = ids.slice(0, 21);
    const assistant = await assistantFor(h);
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: props.kind, selection: { ids: doomed }, action: { type: 'delete' } }), "the assistant deletes 21 of 'Properties'");
    await listedForApproval(h, expect, approvalId);
    const left = await live_(doomed, async () => (await done(expect, rest(h, OWNER), X.RecordList, { objectId: props.id, limit: 500 }, "listing 'Properties'")).records);
    expect.equal(left, 21, 'all 21 stay until someone approves');
  },
  'records.bulk.enrol.ac1': async ({ h, expect }) => {
    const set = await selected(h, expect, 1000, 'set-1000-enrol');
    const flow = await tagging(h, expect, 'Welcome series');
    const sam = rest(h, 'Sam');
    const job = await done(expect, sam, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'enrol', workflowId: flow.id }, batch: { size: 100, everyMinutes: 60 } }, 'enrolling 1,000 in batches of 100 an hour');
    await waitJob(expect, sam, job.id, (j) => j.done >= 100);
    expect.equal((await enrolments(h, expect, flow.id)).size, 100, '100 are enrolled at once');
    for (let hour = 2; hour <= 10; hour++) {
      await h.engine?.advance(60 * 60_000);
      await waitJob(expect, sam, job.id, (j) => j.done >= hour * 100);
      expect.equal((await enrolments(h, expect, flow.id)).size, hour * 100, `${hour * 100} are in after ${hour - 1} hours`);
    }
    expect.equal((await waitJob(expect, sam, job.id)).done, 1000, 'until all 1,000 are in');
  },
  'records.bulk.enrol.ac2': async ({ h, expect }) => {
    const set = await selected(h, expect, 1000, 'set-1000-enrol-refused');
    const flow = await tagging(h, expect, 'Welcome series');
    await withRole(h, 'Kim', { rights: { ...contactRights(), workflows: ['view'] } }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'enrol', workflowId: flow.id } }), `enrolling them over ${d.surface}`);
    });
    expect.equal((await enrolments(h, expect, flow.id)).size, 0, 'nobody is enrolled');
  },
  'records.bulk.enrol.ac3': async ({ h, expect }) => {
    const ids = await many(h, expect, 5);
    const made = await draft(h, expect, 'Not yet live', manual([addTag('never')]));
    const message = refused(expect, await call(rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { ids }, action: { type: 'enrol', workflowId: made.id } }), 'invalid_input', 'enrolling them in a draft', 'action.workflowId');
    mentions(expect, message, ['not published'], 'the error says the workflow is not published');
  },
  'records.bulk.enrol.ac4': async ({ h, expect }) => {
    const ids = await many(h, expect, 100);
    const flow = await live(h, expect, 'Slow series', manual([wait(30, 'days'), addTag('done')]));
    const already = ids.slice(0, 30);
    await done(expect, rest(h, 'Sam'), W.Enrol, { workflowId: flow.id, recordIds: already }, 'enrolling 30 first');
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: 'contact', selection: { ids }, action: { type: 'enrol', workflowId: flow.id } }, 'enrolling all 100');
    const results = job.results ?? [];
    const skipped = results.filter((r) => r.outcome === 'skipped');
    expect.equal(skipped.map((r) => r.recordId).sort(), [...already].sort(), 'the 30 are skipped');
    expect.ok(skipped.every((r) => (r.reason ?? '').length > 0), 'each with a reason');
    expect.equal(results.filter((r) => r.outcome === 'done').length, 70, 'the rest are enrolled');
    const seen = await enrolments(h, expect, flow.id);
    expect.ok(ids.every((id) => seen.get(id) === 1), 'each Contact has one Enrollment');
  },
  'records.bulk.enrol.ac5': async ({ h, expect }) => {
    const set = await selected(h, expect, 500, 'set-500-enrol-sms');
    const flow = await live(h, expect, 'Text blast', manual([await smsFrom(h, expect, 'Hello from Acme')]));
    const assistant = await assistantFor(h);
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'enrol', workflowId: flow.id } }), 'the assistant enrols 500 in a workflow that sends SMS');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the enrolment waits for a person');
    expect.equal((await enrolments(h, expect, flow.id)).size, 0, 'nobody is enrolled meanwhile');
  },
  'records.bulk.enrol.ac6': async ({ h, expect }) => {
    const set = await selected(h, expect, 1000, 'set-1000-enrol-cancel');
    const flow = await tagging(h, expect, 'Batched series');
    const sam = rest(h, 'Sam');
    const job = await done(expect, sam, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'enrol', workflowId: flow.id }, batch: { size: 100, everyMinutes: 60 } }, 'enrolling in 10 batches');
    await waitJob(expect, sam, job.id, (j) => j.done >= 100);
    for (let hour = 2; hour <= 3; hour++) {
      await h.engine?.advance(60 * 60_000);
      await waitJob(expect, sam, job.id, (j) => j.done >= hour * 100);
    }
    expect.equal((await done(expect, sam, R.BulkCancel, { id: job.id }, 'cancelling it after 3 batches')).status, 'cancelled', 'it stops');
    await h.engine?.advance(3 * 60 * 60_000);
    const results = await waitJob(expect, sam, job.id, (j) => j.status === 'cancelled');
    expect.equal([results.done, results.notStarted], [300, 700], 'the results show the rest as not started');
    expect.equal((await enrolments(h, expect, flow.id)).size, 300, 'no more Contacts are enrolled');
  },
  'records.bulk.enrol.ac7': async ({ h, expect }) => {
    const ids = await companies(h, expect, 10);
    const flow = await tagging(h, expect, 'Account review', 'reviewed');
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: 'company', selection: { ids }, action: { type: 'enrol', workflowId: flow.id } }, "enrolling 10 Companies in 'Account review'");
    expect.equal(job.done, 10, 'the bulk job reports 10 enrolled');
    const seen = await enrolments(h, expect, flow.id);
    expect.ok(ids.every((id) => seen.get(id) === 1), 'each Company is enrolled once');
  },
  'records.bulk.enrol.ac8': async ({ h, expect }) => {
    const props = await properties(h, expect);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await property(h, expect, props, `${i + 1} Rue Royale`)).id);
    const flow = await tagging(h, expect, 'Listing follow-up', 'followed-up');
    const job = await runBulk(expect, rest(h, 'Sam'), { kind: props.kind, selection: { ids }, action: { type: 'enrol', workflowId: flow.id } }, 'enrolling 5 properties');
    expect.equal(job.done, 5, 'the bulk job reports 5 enrolled');
    const seen = await enrolments(h, expect, flow.id);
    expect.ok(ids.every((id) => seen.get(id) === 1), 'each property is enrolled once');
  },
  'records.bulk.results.ac1': async ({ h, expect }) => {
    const set = await selected(h, expect, 10_000, 'set-10000');
    const sam = rest(h, 'Sam');
    const job = await done(expect, sam, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: tag(['watched']) }, 'tagging 10,000');
    const seen: number[] = [];
    const finished = await waitJob(expect, sam, job.id, (j) => {
      seen.push(j.progress);
      return j.status === 'finished';
    });
    expect.ok(seen.every((p, i) => i === 0 || p >= (seen[i - 1] ?? 0)), `progress only rises: ${seen.join(', ')}`);
    expect.equal([finished.progress, finished.results?.length], [100, 10_000], 'progress reaches 100%, and the finished job lists 10,000 results');
    expect.ok((await done(expect, sam, R.BulkList, {}, 'the bulk jobs list')).jobs.some((j) => j.id === job.id), 'it is in the bulk jobs list');
  },
  'records.bulk.results.ac2': async ({ h, expect }) => {
    const set = await selected(h, expect, 10_000, 'set-10000');
    const sam = rest(h, 'Sam');
    const job = await done(expect, sam, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: tag(['part']), batch: { size: 100, everyMinutes: 60 } }, 'tagging 10,000 in batches');
    await waitJob(expect, sam, job.id, (j) => j.done === 100);
    const cancelled = await done(expect, sam, R.BulkCancel, { id: job.id }, 'cancelling it part-way');
    expect.equal(cancelled.status, 'cancelled', 'it stops');
    const results = await waitJob(expect, sam, job.id, (j) => j.status === 'cancelled');
    expect.equal([results.done, results.notStarted], [100, 9_900], 'the rest are listed as not started');
    expect.equal(await count(h, expect, both(set, { field: 'tags', op: 'is', value: 'part' })), 100, 'Contacts already tagged keep the tag, and the rest stay untouched');
  },
  'records.bulk.results.ac3': async ({ h, expect }) => {
    const sam = userId(h, 'Sam');
    const set = await selected(h, expect, 300, 'set-300-conflict', () => ({ ownerId: sam }));
    const me = rest(h, 'Sam');
    await runBulk(expect, me, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'update', field: 'ownerId', value: userId(h, 'Kim') } }, 'the owner change');
    const entry = await oneEntry(h, expect, set.ids, 'the owner change');
    const edited = set.ids.slice(0, 3);
    for (const id of edited) await done(expect, rest(h, ADMIN), R.OwnerSet, { recordId: id, ownerId: userId(h, ADMIN) }, 'another User edits one since');
    const undone = await done(expect, me, R.ActivityUndo, { entryId: entry?.id ?? '' }, 'undoing the job');
    expect.equal(undone.conflicts.map((c) => c.recordId).sort(), [...edited].sort(), 'the 3 are listed as conflicts');
    expect.equal(await count(h, expect, both(set, { field: 'ownerId', op: 'is', value: sam })), 297, '297 return to their old owner');
    expect.equal(await count(h, expect, both(set, { field: 'ownerId', op: 'is', value: userId(h, ADMIN) })), 3, 'the 3 keep their newer owner');
  },
  'records.bulk.results.ac5': async ({ h, expect }) => {
    const set = await recipients(h, expect, 5);
    const me = rest(h, 'Sam');
    await runBulk(expect, me, { kind: 'contact', selection: { ids: set.ids }, action: sms('Our spring menu is out') }, 'a bulk SMS to 5 Contacts');
    const entry = (await entries(h, set.ids)).at(-1);
    if (!entry) throw new Error('the finished bulk SMS left no Activity log entry naming its recipients');
    const message = refused(expect, await call(me, R.ActivityUndo, { entryId: entry.id }), 'invalid_input', 'undoing the bulk SMS', 'entryId');
    mentions(expect, message, ['cannot be undone'], 'the tool says sends cannot be undone');
    expect.equal(h.fakes.sms.sent.filter((m) => set.phones.includes(m.to)).length, 5, 'nothing changes: the 5 texts stand, and none is sent again');
  },
  'records.bulk.results.ac4': async ({ h, expect }) => {
    const set = await selected(h, expect, 300, 'set-300-running');
    const job = await done(expect, rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: tag(['slow']), batch: { size: 10, everyMinutes: 60 } }, "Sam's job");
    const kim = rest(h, 'Kim');
    expect.ok(!(await done(expect, kim, R.BulkList, {}, "Kim's bulk jobs")).jobs.some((j) => j.id === job.id), 'Kim cannot see it');
    expect.refused(await call(kim, R.BulkCancel, { id: job.id }), 'not_found', 'Kim cancels it by id');
    const admin = rest(h, ADMIN);
    expect.ok((await done(expect, admin, R.BulkList, {}, "an Admin's bulk jobs")).jobs.some((j) => j.id === job.id), 'an Admin can see it');
    expect.equal((await done(expect, admin, R.BulkCancel, { id: job.id }, 'an Admin cancels it')).status, 'cancelled', 'and cancel it');
  },
  'records.bulk.results.ac6': async ({ h, expect }) => {
    const set = await selected(h, expect, 300, 'set-300-finished');
    const sam = rest(h, 'Sam');
    const job = await runBulk(expect, sam, { kind: 'contact', selection: { filter: set.filter }, action: tag(['done']) }, 'tagging 300');
    expect.equal((await done(expect, sam, R.BulkCancel, { id: job.id }, 'cancelling a finished job')).status, 'finished', 'it answers the job as finished');
    expect.equal((await done(expect, sam, R.BulkGet, { id: job.id }, 'reading it')).status, 'finished', 'nothing changes');
  },
  'records.bulk.update.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    await field(h, expect, 'Budget');
    const set = await selected(h, expect, 50, `set-50-clear-${Date.now().toString(36)}`, (i) => ({ fields: { budget: 200 + i } }));
    const asked = await askFor(h, expect, ADMIN, 'Clear the Budget of these 50 Contacts', [
      { tool: 'records.bulk.start', input: { kind: 'contact', selection: { ids: set.ids }, action: { type: 'update', field: 'budget', value: null } } },
    ]);
    const card = cardOf(expect, asked, 'records.bulk.start', 'clearing Budget');
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, ['budget'], 'the card shows the field');
    expect.equal([...card.recordIds].sort(), [...set.ids].sort(), 'and the 50 Contacts');
    expect.equal(await count(h, expect, both(set, { field: 'budget', op: 'not_empty' })), 50, 'nothing changes until the Admin confirms');
  },
  'records.bulk.enrol.ac9': async ({ h, expect }) => {
    const stamp = Date.now().toString(36);
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push((await done(expect, rest(h, 'Sam'), M.ProspectCreate, { name: `Bakery ${i} ${stamp}`, category: 'bakery', city: 'Lyon', email: `bakery${i}.${stamp}@example.com` }, `prospect ${i + 1} of 30`)).id);
    const wf = await live(h, expect, `Bakery outreach ${stamp}`, manual([{ id: `email-${stamp}`, kind: 'send', channel: 'email', subject: 'Fresh from Acme', body: 'We bake with you in mind.' }]));
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'prospect', selection: { ids }, action: { type: 'enrol', workflowId: wf.id } }), "the assistant enrolling 30 prospects in 'Bakery outreach'");
    const approval = await done(expect, rest(h, 'Sam'), R.ApprovalGet, { id: approvalId }, 'the approval');
    expect.equal(approval.status, 'waiting', 'the enrolment waits in the Approvals list');
    expect.ok(JSON.stringify(approval).includes('records.bulk.start'), `as a bulk send (${JSON.stringify(approval).slice(0, 200)})`);
    await h.engine?.settle();
    const { rows } = await h.pools.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM workflow_enrollments WHERE workflow_id = $1', [wf.id]);
    expect.equal(rows[0]?.n, 0, 'nobody is enrolled until someone approves');
  },
} satisfies Bindings;

async function poll(expect: Expect, d: Driver, id: string) {
  for (let i = 0; i < 2400; i++) {
    const job = await done(expect, d, C.ExportGet, { id }, 'reading the export');
    if (job.status === 'finished') return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the export');
}
