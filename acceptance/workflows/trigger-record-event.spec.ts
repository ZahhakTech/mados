// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { T as Tasks, task } from '../_support/crm.ts';
import { ADMIN, C, KIM, R, USER, W, ada, addTag, bob, cast, done, enrolled, enrollmentsOf, key, notEnrolled, removeTag, rest, settle, trigger, userId } from '../_support/workflows.ts';
import { allEnrollments, handed, listening, publishRefusedAfter, quiet, viewOnlyAddsTrigger } from './helpers-triggers.ts';
import { poll } from '../_support/steps.ts';
import { sendMarks, sentSince } from '../_support/imports.ts';
import * as I from '../contracts/imports.ts';
import { SMS_TOOLS, smsFrom } from './helpers-build.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.record-event.ac1': [...LISTEN, 'contacts.create', 'records.tags.add'],
  'workflows.trigger.record-event.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.record-event.ac3': ['workflows.create', 'workflows.get', 'workflows.publish', 'custom-fields.create', 'custom-fields.delete'],
  'workflows.trigger.record-event.ac4': [...LISTEN, 'contacts.create', 'contacts.update'],
  'workflows.trigger.record-event.ac5': [...LISTEN, ...SMS_TOOLS, 'imports.sources.connect', 'imports.sources.start', 'imports.get', 'contacts.create', 'contacts.get'],
  'workflows.trigger.record-event.ac6': [...LISTEN, 'contacts.create', 'records.tags.add', 'records.tags.remove'],
  'workflows.trigger.record-event.ac7': [...LISTEN, 'contacts.create', 'records.tags.add'],
  'workflows.trigger.record-event.ac8': [...LISTEN, 'contacts.create', 'tasks.create', 'tasks.complete'],
  'workflows.trigger.record-event.ac9': [...LISTEN, 'contacts.create', 'records.notes.create'],
  'workflows.trigger.record-event.ac10': [...LISTEN, 'contacts.create', 'contacts.dnd.set'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.trigger.record-event.ac1': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'VIP welcome', trigger(T.tagAdded, { tag: 'vip' }));
    const a = await ada(h, expect);
    await done(expect, rest(h, KIM), R.TagsAdd, { recordId: a.id, tags: ['vip'] }, 'Kim adds vip to Ada');
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the tag');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 1, 'Ada is enrolled once');
    await handed(h, expect, e.id, ['vip'], 'the tag event');
    const text = JSON.stringify(e.startedBy) + JSON.stringify((await settle(h, expect, e.id, () => true)).log);
    expect.ok(text.includes(userId(h, KIM)) || text.toLowerCase().includes('kim'), `her log says Kim added the tag, got ${text.slice(0, 400)}`);
  },

  'workflows.trigger.record-event.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'VIP welcome', trigger(T.tagAdded, { tag: 'vip' }));
  },

  'workflows.trigger.record-event.ac3': async ({ h, expect }) => {
    const name = `Region ${key('f')}`;
    const field = await done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name, type: 'text' }, 'adding the field Region');
    const spec = trigger(T.fieldChanged, { kind: 'contact', field: field.key }, { filter: { field: field.key, op: 'is', value: 'North' } });
    const text = await publishRefusedAfter(h, expect, 'Paris Contacts', spec, async () => {
      await done(expect, rest(h, ADMIN), R.CustomFieldDelete, { ids: [field.id] }, 'deleting the field Region');
    });
    expect.ok(text.toLowerCase().includes(field.key) || text.includes(name), `the error names the missing field, got ${text}`);
  },

  'workflows.trigger.record-event.ac4': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Paris Contacts', trigger(T.fieldChanged, { kind: 'contact', field: 'city', to: 'Paris' }));
    const b = await bob(h, expect, { city: 'Lyon' });
    const c = await cast(h, expect, 'Cy');
    await done(expect, rest(h, USER), C.ContactUpdate, { id: b.id, city: 'Paris' }, "Bob's City changes to Paris");
    await enrolled(h, expect, wf.id, b.id, 'Bob enrolled');
    await done(expect, rest(h, USER), C.ContactUpdate, { id: c.id, city: 'Nice' }, "Cy's City changes to Nice");
    await notEnrolled(h, expect, wf.id, c.id, 'Cy');
  },

  'workflows.trigger.record-event.ac6': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Hot prospects', trigger(T.tagAdded, { tag: 'hot' }), [removeTag('hot'), addTag('hot')]);
    const a = await ada(h, expect);
    await done(expect, rest(h, USER), R.TagsAdd, { recordId: a.id, tags: ['hot'] }, 'Sam adds hot to Ada');
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled');
    await settle(h, expect, e.id, (x) => x.status !== 'active', 'her Enrollment to finish');
    await quiet(4_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 1, "the workflow's own change does not enrol Ada a second time");
  },

  'workflows.trigger.record-event.ac7': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'VIP welcome', trigger(T.tagAdded, { tag: 'vip' }));
    const before = (await allEnrollments(h, expect, wf.id)).length;
    const z = await cast(h, expect, 'Zygmunt');
    await done(expect, rest(h, 'Birch Admin', 'Birch'), R.TagsAdd, { recordId: z.id, tags: ['vip'] }, 'the Admin of Birch adds vip to Zygmunt');
    await quiet();
    const after = await allEnrollments(h, expect, wf.id);
    expect.equal(after.length, before, 'nothing is enrolled in Acme');
    expect.ok(!after.some((e) => e.record?.id === z.id), 'Zygmunt never reaches the Acme workflow');
  },

  'workflows.trigger.record-event.ac8': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Follow-up done', trigger(T.taskCompleted));
    const a = await ada(h, expect);
    const t = await task(h, expect, 'Call Ada back', { recordIds: [a.id], assigneeIds: [userId(h, KIM)] });
    await done(expect, rest(h, KIM), Tasks.TaskComplete, { id: t.id }, 'Kim completes the Task');
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the completed Task');
    await handed(h, expect, e.id, [t.id], 'the Task');
  },

  'workflows.trigger.record-event.ac9': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Note review', trigger(T.noteAdded));
    const b = await bob(h, expect);
    const body = `Called about the renewal ${key('n')}`;
    await done(expect, rest(h, USER), R.NoteCreate, { recordIds: [b.id], body }, 'Sam adds a note to Bob');
    const e = await enrolled(h, expect, wf.id, b.id, 'Bob enrolled by the note');
    await handed(h, expect, e.id, [body], "the note's text");
  },

  'workflows.trigger.record-event.ac10': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'DND changed', trigger(T.dndChanged, { on: true }));
    const a = await ada(h, expect);
    await done(expect, rest(h, USER), C.DndSet, { id: a.id, channels: ['sms'], on: true }, "Ada's DND is turned on for SMS");
    await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the DND change');
  },
  'workflows.trigger.record-event.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const wf = await listening(h, expect, `VIP welcome ${key('w')}`, trigger(T.tagAdded, { tag: 'vip' }), [await smsFrom(h, expect, 'Welcome to the VIP list!')]);
    const token = `hubspot-${key('k')}`;
    const ada_ = { kind: 'contact' as const, id: 'c1', firstName: 'Ada', lastName: null, email: a.email ?? '', phone: null, companyName: null, companyId: null, tags: ['vip'], fields: {}, ownerId: null, source: null, address: null, dateOfBirth: null, timeZone: null, dnd: { all: false, channels: [] }, createdAt: null };
    h.fakes.importSources.addBusiness('hubspot', { id: `biz-${key('b')}`, name: 'Acme on HubSpot', contacts: [ada_] }, { token });
    const marks = sendMarks(h);
    const admin = rest(h, ADMIN);
    const connected = await done(expect, admin, I.SourceConnect, { source: 'hubspot', token }, "connecting Acme's HubSpot");
    const started = await done(expect, admin, I.SourceStart, { connectionId: connected.connection?.id ?? '' }, "importing Ada's past");
    await poll(async () => {
      await h.engine?.settle();
      return (await done(expect, admin, I.ImportGet, { id: started.id }, 'reading the import')).status === 'finished' ? true : null;
    }, 'the import finishing', 60_000);
    const now = await done(expect, rest(h, USER), C.ContactGet, { id: a.id }, 'reading Ada');
    expect.ok(now.tags.some((t) => t.name === 'vip'), `the Import brings in Ada's tag 'vip' (tags ${JSON.stringify(now.tags.map((t) => t.name))})`);
    await notEnrolled(h, expect, wf.id, a.id, "the imported tag starts no 'VIP welcome'");
    expect.equal(sentSince(h, marks, a), [], 'nothing is sent');
  },
} satisfies Bindings;
