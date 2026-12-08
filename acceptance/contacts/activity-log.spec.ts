// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, HIDES_BUDGET, R, VIEW_ONLY, ada, call, clock, done, entries, field, forbidden, getContact, lastEntry, mentions, passTo, refused, rest, userId, withRole,
} from '../_support/steps.ts';
import { ACCOUNT_TOOLS, V, fresh, sms } from '../_support/messaging.ts';
import { live, manual, run, setField } from '../workflows/helpers-build.ts';
import { scopedKey } from '../_support/platform.ts';

export const uses: BindingFile['uses'] = {
  'contacts.activity-log.ac1': ['contacts.create', 'contacts.update', 'keys.create'],
  'contacts.activity-log.ac3': ['contacts.get'],
  'contacts.activity-log.ac4': ['custom-fields.list', 'custom-fields.create'],
  'contacts.activity-log.ac7': ['contacts.export-data'],
  'contacts.activity-log.ac2': ['contacts.create', 'contacts.get', 'activity-log.undo', 'workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get'],
  'contacts.activity-log.ac6': ['contacts.create', 'activity-log.undo', 'conversations.send', 'conversations.messages.get', ...ACCOUNT_TOOLS],
};

export default {
  'contacts.activity-log.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, city: 'Paris' }, 'a User edits Ada');
    const key = await scopedKey(h, expect, { contacts: ['view', 'edit'] });
    await done(expect, key.driver, C.ContactUpdate, { id: a.id, city: 'Lyon' }, 'an App edits Ada');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    await done(expect, assistant.driver('mcp'), C.ContactUpdate, { id: a.id, city: 'Nice' }, "Sam's Connected assistant edits Ada");
    const log = await done(expect, rest(h, ADMIN), R.ActivityList, { recordId: a.id }, "the Admin opens Ada's Activity log");
    const edits = log.entries.filter((e) => e.lines.some((l) => l.recordId === a.id && JSON.stringify(l.after).includes('"city"')));
    const byKind = (kind: string) => edits.find((e) => e.principal.kind === kind);
    const user = byKind('user');
    const app = byKind('app');
    const agent = edits.find((e) => e.principal.kind !== 'user' && e.principal.kind !== 'app');
    expect.equal(user?.principal.id, userId(h, 'Sam'), 'one entry names Sam');
    expect.equal(user?.onBehalfOf ?? null, null, 'who acted for himself');
    expect.equal(app?.principal.id, key.key.id, 'one entry names the App');
    expect.equal(agent?.onBehalfOf, userId(h, 'Sam'), 'one entry names the assistant, acting for Sam');
    const cities = (e: typeof user) => {
      const line = e?.lines.find((l) => l.recordId === a.id);
      return [(line?.before as { city?: unknown } | null)?.city, (line?.after as { city?: unknown } | null)?.city];
    };
    expect.equal([cities(user), cities(app), cities(agent)], [[null, 'Paris'], ['Paris', 'Lyon'], ['Lyon', 'Nice']], 'each with before and after values');
  },
  'contacts.activity-log.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    expect.equal(a.type, 'lead', 'Ada starts as a lead');
    const wf = await live(h, expect, 'Make customer', manual([setField('type', 'customer')]));
    await run(h, expect, wf.id, a.id);
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).type, 'customer', "the workflow changed Ada's type");
    const changed = (await entries(h, a.id)).filter((e) => e.principalKind === 'workflow').at(-1);
    expect.ok(changed, "the workflow's change is in Ada's Activity log");
    await passTo(h, clock(h) + 3_600_000);
    await done(expect, rest(h, ADMIN), R.ActivityUndo, { entryId: changed?.id ?? '' }, 'undoing that entry an hour later');
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).type, 'lead', 'the old type returns');
    const undo = (await entries(h, a.id)).at(-1);
    expect.equal(undo?.undoOf, changed?.id, 'a new entry records the undo');
  },
  'contacts.activity-log.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = await sms(h, expect, a.id, fresh('Your order is ready'));
    const entry = await lastEntry(h, message.id);
    const text = refused(expect, await call(rest(h, ADMIN), R.ActivityUndo, { entryId: entry.id }), 'invalid_input', 'undoing the send entry', 'entryId');
    mentions(expect, text, ['undo'], 'the tool says sends cannot be undone');
    const after = await done(expect, rest(h, ADMIN), V.MessageGet, { id: message.id }, 'reading the message');
    expect.equal(after.status === 'cancelled', false, 'nothing changes');
  },
  'contacts.activity-log.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, email: 'ada.first@example.com' }, 'a User changes her email');
    const first = await lastEntry(h, a.id);
    await done(expect, rest(h, 'Kim'), C.ContactUpdate, { id: a.id, email: 'ada.later@example.com' }, 'another User changes it again');
    for (const d of h.as(ADMIN, { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, R.ActivityUndo, { entryId: first.id }), 'invalid_input', `undoing the first change over ${d.surface}`, 'entryId');
      mentions(expect, message, ['ada.later@example.com'], 'a conflict shows the newer email');
    }
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).email, 'ada.later@example.com', 'it stays');
  },
  'contacts.activity-log.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { budget: 4321 } }, "Ada's Budget changes");
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const log = await done(expect, rest(h, 'Kim'), R.ActivityList, { recordId: a.id }, "opening Ada's Activity log");
      expect.ok(log.entries.length > 0, 'the log shows her other entries');
      expect.ok(!JSON.stringify(log).includes('budget') && !JSON.stringify(log).includes('4321'), 'the Budget change is not listed');
    });
  },
  'contacts.activity-log.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, email: 'ada.new@example.com' }, "Ada's email changes");
    const change = await lastEntry(h, a.id);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      const kim = rest(h, 'Kim');
      forbidden(expect, await call(kim, R.ActivityUndo, { entryId: change.id }), 'undoing that entry');
      const log = await done(expect, kim, R.ActivityList, { recordId: a.id }, 'reading the log');
      expect.ok(log.entries.some((e) => e.id === change.id), 'they can still read the log');
    });
  },
  'contacts.activity-log.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, C.ContactExportData, { id: a.id }, "exporting Ada's data");
    const exported = await lastEntry(h, a.id);
    const message = refused(expect, await call(admin, R.ActivityUndo, { entryId: exported.id }), 'invalid_input', 'undoing the export', 'entryId');
    mentions(expect, message, ['cannot be undone'], 'the tool says exports cannot be undone');
    expect.equal((await lastEntry(h, a.id)).id, exported.id, 'nothing changes');
  },
} satisfies Bindings;
