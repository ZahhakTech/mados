// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { productSpan } from '../../tests/src/acceptance/timing.ts';
import {
  ident,
  ADMIN, C, HIDES_BUDGET, MISSING, ONE_TO_ONE, R, ada, bob, call, done, entries, field, getContact, label, mentions, refused, rest, unknownField, userId, withRole,
} from '../_support/steps.ts';
import { MAILBOX_TOOLS, mailbox, mailToSam } from '../_support/email.ts';
import { READ_TOOLS, fresh } from '../_support/messaging.ts';
import { P, operatorAsks, operatorIn } from '../_support/platform.ts';
import { AGENT_TURN_TOOLS, keptFromAgent, liveAgent } from '../records/principals.ts';
import { promptsSince, textAgent, withAgent } from '../_support/live-agents.ts';
import { AGENT_RUN_TOOLS, agentRun, aiToolCalls, approvalsText, modelCallsSince, sendLimitOn } from '../workflows/helpers-logic.ts';

async function folders(h: Harness, expect: Expect) {
  return (await done(expect, rest(h, ADMIN), R.CustomFieldList, { kind: 'contact' }, 'listing field folders')).folders;
}

async function folder(h: Harness, expect: Expect, name: string) {
  return (await folders(h, expect)).find((f) => f.name === name) ?? done(expect, rest(h, ADMIN), R.FolderCreate, { kind: 'contact', name }, `adding the folder ${name}`);
}

async function timeline(h: Harness, expect: Expect, who: string, recordId: string, types?: string[]) {
  return (await done(expect, rest(h, who), R.TimelineList, { recordId, ...(types ? { types } : {}) }, `${who} reads the timeline`)).entries;
}

export const uses: BindingFile['uses'] = {
  'contacts.timeline.ac5': [...AGENT_TURN_TOOLS, 'contacts.create', 'custom-fields.list', 'custom-fields.create', 'records.notes.create'],
  'contacts.view.ac6': [...AGENT_RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'contacts.view.ac1': ['records.notes.create', 'records.links.add', 'records.links.list', 'records.link-labels.list', 'records.link-labels.create', 'records.timeline.list', 'custom-fields.list'],
  'contacts.view.ac3': ['custom-fields.list', 'custom-fields.create'],
  'contacts.view.ac7': ['operator-access.request', 'operator-access.decide'],
  'contacts.record-page.layout.ac1': ['contacts.layout.get', 'custom-fields.list', 'custom-field-folders.create'],
  'contacts.record-page.layout.ac2': ['custom-fields.list', 'custom-fields.create'],
  'contacts.record-page.layout.ac3': ['contacts.layout.get'],
  'contacts.record-page.layout.ac4': ['contacts.layout.get', 'custom-fields.list', 'custom-field-folders.create', 'custom-field-folders.delete'],
  'contacts.timeline.ac1': ['records.notes.create', 'contacts.update', 'tasks.create'],
  'contacts.timeline.ac3': ['contacts.update', 'custom-fields.list', 'custom-fields.create'],
  'contacts.timeline.ac2': ['contacts.create', 'records.notes.create'],
  'contacts.timeline.ac4': [...MAILBOX_TOOLS, ...READ_TOOLS, 'contacts.create', 'records.timeline.list'],
};

export default {
  'contacts.view.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const agent = liveAgent(h, ['contacts.get']);
    keptFromAgent(expect, await call(agent.driver, C.ContactGet, { id: b.id }), [ident(h, 'bob@example.com'), ident(h, '+12025550199')], 'the Live AI agent reading Bob');
  },
  'contacts.view.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const a = await ada(h, expect, { tags: ['vip', 'webinar-2026'], ownerId: userId(h, 'Kim') });
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [a.id], body: 'Met at the expo.' }, 'a note');
    const spouse = await label(h, expect, 'spouse', ONE_TO_ONE);
    await done(expect, sam, R.LinkAdd, { fromId: a.id, toId: b.id, labelId: spouse.id }, 'a link to Bob');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const { value: page, ms: took } = await productSpan(h, () => getContact(expect, d, a.id, `opening Ada over ${d.surface}`));
      expect.ok(took <= 300, `Ada opens within the 300 ms budget (took ${took} ms over ${d.surface})`);
      expect.equal([page.tags.map((t) => t.name).sort(), page.ownerId, page.followerIds], [['vip', 'webinar-2026'], userId(h, 'Kim'), []], 'her tags, owner and followers');
    }
    expect.ok((await folders(h, expect)).some((f) => f.isDefault), 'her fields come grouped by folder');
    expect.ok((await done(expect, sam, R.LinkList, { recordId: a.id }, 'her links')).links.some((l) => l.other.id === b.id), 'the link to Bob');
    expect.ok((await timeline(h, expect, 'Sam', a.id)).some((e) => e.refId === note.id), 'and the timeline');
  },
  'contacts.view.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const op = operatorIn(h, 'Acme');
    refused(expect, await call(op.driver, C.ContactGet, { id: a.id }), 'forbidden', 'the Operator opening Ada with no support approval');
    const asked = await operatorAsks(h, expect, op.driver, ['Acme']);
    const approved = await done(expect, rest(h, ADMIN), P.OperatorDecide, { id: asked.id, decision: 'approve' }, "Acme's Admin approving it");
    expect.ok(Date.parse(approved.expiresAt) > Date.now(), 'the access has an expiry');
    const read = await done(expect, op.driver, C.ContactGet, { id: a.id }, 'the Operator opening Ada again');
    expect.equal(read.id, a.id, 'the read works');
    expect.ok((await entries(h, a.id)).some((e) => e.principalKind === 'operator' && e.principalId === op.id), "Acme's Activity log names the Operator");
  },
  'contacts.view.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const kim = rest(h, 'Kim');
      const [seen, missing] = [await call(kim, C.ContactGet, { id: a.id }), await call(kim, C.ContactGet, { id: MISSING })];
      expect.refused(seen, 'not_found', "opening Ada's link");
      expect.equal(seen, missing, 'exactly as for an id that never existed');
    });
  },
  'contacts.view.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 98_765 } });
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const drivers = [...h.as('Kim', { subAccount: 'Acme' }).drivers, h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp')];
      for (const d of drivers) {
        const outcome = await call(d, C.ContactGet, { id: a.id });
        expect.done(outcome, `reading Ada over ${d.surface}`);
        const text = JSON.stringify(outcome);
        expect.ok(!text.includes('budget') && !text.includes('98765'), `Budget and its value appear nowhere over ${d.surface}`);
      }
    });
  },
  'contacts.view.ac4': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const outcome = await call(d, C.ContactGet, { id: MISSING });
      expect.refused(outcome, 'not_found', `a Contact id that never existed, over ${d.surface}`);
      expect.ok(!outcome.ok && outcome.status === 404, 'never a server error');
    }
  },
  'contacts.view.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    expect.refused(await call(rest(h, 'Lee', 'Acme'), C.ContactGet, { id: a.id }), 'not_found', 'Lee opens Ada by id');
  },
  'contacts.record-page.layout.ac1': async ({ h, expect }) => {
    const [billing, social] = [await folder(h, expect, 'Billing'), await folder(h, expect, 'Social')];
    const kimBefore = await done(expect, rest(h, 'Kim'), C.LayoutGet, {}, "Kim's layout");
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      await done(expect, d, C.LayoutSet, { folders: [{ id: billing.id, hidden: false }, { id: social.id, hidden: true }] }, `Sam's layout over ${d.surface}`);
    }
    const sams = await done(expect, rest(h, 'Sam'), C.LayoutGet, {}, "Sam's layout");
    expect.equal(sams.folders[0], { id: billing.id, hidden: false }, 'Billing is at the top for Sam');
    expect.ok(sams.folders.some((f) => f.id === social.id && f.hidden), 'Social is hidden for Sam');
    expect.equal(await done(expect, rest(h, 'Kim'), C.LayoutGet, {}, "Kim's layout"), kimBefore, "Kim's pages are unchanged");
  },
  'contacts.record-page.layout.ac2': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), C.LayoutSet, { folders: [], fieldKeys: ['budget'] }), 'fieldKeys', 'adding Budget to the layout through REST');
    });
  },
  'contacts.record-page.layout.ac3': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const before = await done(expect, sam, C.LayoutGet, {}, 'the layout before');
    const message = refused(expect, await call(sam, C.LayoutSet, { folders: [{ id: MISSING, hidden: false }] }), 'invalid_input', 'a layout naming a missing folder', 'folders');
    mentions(expect, message, [MISSING], 'the error names that folder');
    expect.equal(await done(expect, sam, C.LayoutGet, {}, 'the layout after'), before, 'the old layout stays');
  },
  'contacts.record-page.layout.ac4': async ({ h, expect }) => {
    const social = await folder(h, expect, 'Social');
    const billing = await done(expect, rest(h, ADMIN), R.FolderCreate, { kind: 'contact', name: 'Billing' }, 'a Billing folder');
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.LayoutSet, { folders: [{ id: billing.id, hidden: false }, { id: social.id, hidden: false }] }, 'Billing at the top');
    await done(expect, rest(h, ADMIN), R.FolderDelete, { id: billing.id }, 'an Admin deletes Billing');
    const layout = await done(expect, sam, C.LayoutGet, {}, 'Sam opens Ada');
    expect.ok(!layout.folders.some((f) => f.id === billing.id), 'Billing is gone from the page');
    expect.equal(layout.folders[0]?.id, social.id, "the remaining folders keep Sam's order");
    await getContact(expect, sam, (await ada(h, expect)).id, 'the page opens');
  },
  'contacts.timeline.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [a.id], body: 'A note' }, 'a note');
    await done(expect, sam, C.ContactUpdate, { id: a.id, city: 'Paris' }, 'a field change');
    const task = await done(expect, sam, R.TaskCreate, { title: 'Call back', recordIds: [a.id] }, 'a Task');
    const all = await timeline(h, expect, 'Sam', a.id);
    const kinds = all.filter((e) => ['note', 'field-change', 'task'].includes(e.type)).map((e) => e.type);
    expect.equal(kinds, ['task', 'field-change', 'note'], 'all three show, newest first');
    expect.equal(all.find((e) => e.type === 'task')?.refId, task.id, 'the Task is the one added');
    expect.equal((await timeline(h, expect, 'Sam', a.id, ['note'])).map((e) => e.refId), [note.id], 'the filter leaves only the note');
  },
  'contacts.timeline.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { budget: 4_000 } }, "Ada's Budget changes");
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const entries = await timeline(h, expect, 'Kim', a.id);
      expect.ok(!entries.some((e) => e.field === 'budget' || JSON.stringify(e).includes('4000')), 'the Budget change is not listed');
    });
  },
  'contacts.timeline.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), R.TimelineList, { recordId: a.id, types: ['gossip'] }), 'invalid_input', 'an unknown entry type through REST', 'types');
    mentions(expect, message, [...R.TIMELINE_TYPES], 'the error lists the allowed types');
  },
  'contacts.timeline.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const browser = await h.browser();
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    await page.goto(browser.path('Acme', `contacts/${a.id}`));
    await page.getByText('Ada', { exact: false }).first().waitFor({ state: 'visible', timeout: 15_000 });
    const body = fresh('Called about the renewal');
    await done(expect, rest(h, 'Kim'), R.NoteCreate, { recordIds: [a.id], body }, 'another User adds a note to Ada');
    const shown = await page.getByText(body).first().waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false);
    expect.ok(shown, 'the note appears on the open timeline without a reload');
  },
  'contacts.timeline.ac4': async ({ h, expect }) => {
    await mailbox(h, expect);
    const address = `ada.${Date.now().toString(36)}@example.com`;
    const a = await ada(h, expect, { email: address });
    const subject = fresh('Private renewal');
    await mailToSam(h, expect, a.id, address, subject);
    expect.ok(JSON.stringify(await timeline(h, expect, 'Sam', a.id)).includes(subject), 'Sam sees the email on her timeline');
    const kims = JSON.stringify(await timeline(h, expect, 'Kim', a.id));
    expect.ok(!kims.includes(subject), 'Kim does not, and nothing on her timeline hints that it exists');
  },
  'contacts.view.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const bobEmail = ident(h, 'bob.private@example.com');
    const b = await bob(h, expect, { email: bobEmail });
    await sendLimitOn(h, expect, async () => {
      const mark = modelCallsSince(h, 0).length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['contacts.get'], [{ tool: 'contacts.get', input: { id: b.id } }, { text: 'I looked Bob up.' }]);
      const read = aiToolCalls(e, stepId).find((c) => c.tool === 'contacts.get');
      expect.ok(read?.approvalId, `the read of Bob waits for a person's approval: ${JSON.stringify(aiToolCalls(e, stepId))}`);
      expect.ok((await approvalsText(h, expect)).includes(read?.approvalId ?? 'none'), 'in the Approvals list');
      const seen = modelCallsSince(h, mark).map((c) => c.prompt).join('\n');
      expect.ok(!seen.includes(bobEmail), `nothing about Bob is returned before that (${b.id})`);
    });
  },
  'contacts.timeline.ac5': async ({ h, expect }) => {
    const internal = await field(h, expect, 'Internal code');
    const secret = `IC-${Date.now().toString(36)}-4417`;
    const note = `Staff only: payment dispute ${Date.now().toString(36)}`;
    const a = await ada(h, expect, { fields: { [internal.key]: secret } });
    await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: note }, 'Sam adds an internal note on Ada');
    await withAgent(h, expect, { tools: ['conversations.send'], visibleFields: [] }, async () => {
      const earlier = `I booked a deep clean last week ${Date.now().toString(36)}`;
      await textAgent(h, expect, a, earlier, [{ text: 'Thanks, noted.' }], 'Ada writes to the business');
      const { mark } = await textAgent(h, expect, a, 'What did I tell you before?', [{ tool: 'contacts.get', input: { id: a.id } }, { tool: 'records.timeline.list', input: { recordId: a.id } }, { text: 'You told us about your deep clean.' }], "it reads Ada's history");
      await h.engine?.settle();
      const prompts = promptsSince(h, mark);
      expect.ok(prompts.includes(earlier), 'it gets her conversation with the business');
      expect.ok(!prompts.includes(note), 'never the note');
      expect.ok(!prompts.includes(secret), 'never the staff-only field');
    });
  },
} satisfies Bindings;

