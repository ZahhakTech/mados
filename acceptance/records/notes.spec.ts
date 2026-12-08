// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  C, PDF, R, VIEW_ONLY, ada, call, checkLink, companyLabel, done, entries, forbidden, lastEntry, loggedBy, mentions, northwind, notified, opportunity, pipeline,
  properties, property, refused, rest, tooBig, undoLast, userId, withRole,
} from '../_support/crm.ts';
import { liveAgent } from './principals.ts';
import { ASK_TOOLS, askFor, callsOf, loggedByInApp } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

async function noteIds(h: Harness, expect: Expect, recordId: string): Promise<(string | null)[]> {
  const timeline = await done(expect, rest(h, 'Sam'), R.TimelineList, { recordId, types: ['note'] }, "reading Ada's timeline");
  return timeline.entries.map((e) => e.refId);
}

const ATTACHMENT = { name: 'quote.pdf', contentType: 'application/pdf', contentBase64: PDF };

export const uses: BindingFile['uses'] = {
  'records.note.add.ac7': ['contacts.create', 'contacts.get', 'records.timeline.list'],
  'records.note.add.ac1': ['records.timeline.list', 'notifications.list', 'contacts.create'],
  'records.note.add.ac6': ['notifications.list', 'contacts.create'],
  'records.note.edit.ac1': ['records.timeline.list', 'contacts.create'],
  'records.note.edit.ac4': ['records.timeline.list', 'activity-log.undo', 'records.files.link', 'contacts.create'],
  'records.note.add.ac2': ['contacts.create'],
  'records.note.add.ac3': ['contacts.create'],
  'records.note.add.ac4': ['contacts.create'],
  'records.note.edit.ac2': ['contacts.create'],
  'records.note.edit.ac3': ['contacts.create'],
  'records.note.add.ac5': ['records.timeline.list', 'contacts.create', 'pipelines.create', 'opportunities.create'],
  'records.note.add.ac9': ['records.timeline.list', 'contacts.create', 'companies.create', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add'],
  'records.note.add.ac10': [
    'records.timeline.list', 'contacts.create', 'custom-objects.create', 'custom-objects.records.create', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add',
  ],
  'records.note.add.ac8': [...ASK_TOOLS, 'contacts.create', 'records.notes.create', 'records.timeline.list'],
};


export default {
  'records.note.add.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const secret = 'Internal: discount approved up to 30 percent';
    await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: secret }, 'an internal note on Ada');
    const agent = liveAgent(h, ['contacts.get', 'records.timeline.list']);
    for (const outcome of [await call(agent.driver, R.TimelineList, { recordId: a.id }), await call(agent.driver, C.ContactGet, { id: a.id })]) {
      expect.ok(!JSON.stringify(outcome).includes('discount approved'), `the note's text never reaches the Live AI agent: ${JSON.stringify(outcome).slice(0, 300)}`);
    }
  },
  'records.note.add.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      const note = await done(expect, d, R.NoteCreate, { recordIds: [a.id], body: 'Sent the quote.', attachments: [ATTACHMENT], mentionIds: [userId(h, 'Kim')] }, `adding a note over ${d.surface}`);
      expect.equal(note.attachments.map((x) => x.name), ['quote.pdf'], 'the note keeps the PDF');
      expect.ok((await noteIds(h, expect, a.id)).includes(note.id), "the note shows on Ada's timeline");
      expect.ok((await notified(h, expect, 'Kim', a.id)) > 0, 'Kim gets a Notification');
      await loggedBy(h, expect, note.id, 'Sam', 'adding the note');
    }
  },
  'records.note.add.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const logged = (await entries(h, a.id)).length;
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.NoteCreate, { recordIds: [a.id], body: 'Hello' }), `over ${d.surface}`);
    });
    expect.equal((await entries(h, a.id)).length, logged, 'nothing is written');
  },
  'records.note.add.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const logged = (await entries(h, a.id)).length;
    const big = { name: 'huge.pdf', contentType: 'application/pdf', contentBase64: tooBig() };
    const message = refused(expect, await call(rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: 'Big', attachments: [big] }), 'invalid_input', 'a note with a huge attachment', 'attachments');
    mentions(expect, message, ['25 MB'], 'the error names the limit');
    expect.equal((await entries(h, a.id)).length, logged, 'the note is not saved');
  },
  'records.note.add.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const logged = (await entries(h, a.id)).length;
    const message = refused(expect, await call(rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: '' }), 'invalid_input', 'an empty note', 'body');
    mentions(expect, message, ['empty'], 'the error says the note is empty');
    expect.equal((await entries(h, a.id)).length, logged, 'nothing is written');
  },
  'records.note.add.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: 'Kim, look', mentionIds: [userId(h, 'Kim')] }, 'mentioning Kim');
      expect.ok(note.unnotified.some((u) => u.userId === userId(h, 'Kim')), 'the author is told Kim cannot see Ada');
      expect.equal(await notified(h, expect, 'Kim', a.id), 0, 'Kim gets no Notification');
    });
  },
  'records.note.edit.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [a.id], body: 'Call on Friday' }, 'adding the note');
    const edited = await done(expect, sam, R.NoteUpdate, { id: note.id, body: 'Call on Monday', version: note.version }, 'editing it');
    expect.equal(edited.body, 'Call on Monday', 'the new text shows');
    expect.ok((await noteIds(h, expect, a.id)).includes(note.id), 'on the timeline');
    const logged = JSON.stringify((await lastEntry(h, note.id)).lines);
    expect.ok(logged.includes('Call on Friday') && logged.includes('Call on Monday'), 'the Activity log holds both texts');
  },
  'records.note.edit.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: 'Private' }, 'adding a note');
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      const kim = rest(h, 'Kim');
      forbidden(expect, await call(kim, R.NoteUpdate, { id: note.id, body: 'Changed', version: note.version }), 'editing it');
      forbidden(expect, await call(kim, R.NoteDelete, { id: note.id }), 'deleting it');
    });
  },
  'records.note.edit.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id], body: 'Call on Friday' }, 'adding the note');
    await done(expect, rest(h, 'Kim'), R.NoteUpdate, { id: note.id, body: 'Kim moved it to Tuesday', version: note.version }, 'another User saves first');
    const message = refused(expect, await call(rest(h, 'Sam'), R.NoteUpdate, { id: note.id, body: 'Call on Monday', version: note.version }), 'invalid_input', 'saving an older version', 'version');
    mentions(expect, message, ['Kim moved it to Tuesday'], 'the conflict shows the newer text');
  },
  'records.note.edit.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [a.id], body: 'With a file', attachments: [ATTACHMENT] }, 'adding the note');
    await done(expect, sam, R.NoteDelete, { id: note.id }, 'deleting it');
    expect.ok(!(await noteIds(h, expect, a.id)).includes(note.id), 'it leaves the timeline');
    await undoLast(h, expect, sam, note.id, 'undoing');
    expect.ok((await noteIds(h, expect, a.id)).includes(note.id), "the note is back on Ada's timeline");
    const fileId = note.attachments[0]?.fileId ?? '';
    await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId }, 'opening the attachment'), 'with its attachment');
  },
  'records.note.add.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: 'Ada website', contactId: a.id });
    const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [a.id, deal.id], body: 'Sent the proposal.' }, 'adding a note linked to Ada and the Opportunity');
    expect.ok((await noteIds(h, expect, a.id)).includes(note.id), "the note shows on Ada's timeline");
    expect.ok((await noteIds(h, expect, deal.id)).includes(note.id), "and on the Opportunity's");
  },
  'records.note.add.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const n = await northwind(h, expect);
    const employee = await companyLabel(h, expect, 'employee');
    await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: n.id, labelId: employee.id }, 'Ada works at Northwind');
    const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [n.id, a.id], body: 'Renewal is due in March.' }, 'adding a note to Northwind linked to Ada');
    expect.ok((await noteIds(h, expect, n.id)).includes(note.id), "the note shows on Northwind's timeline");
    expect.ok((await noteIds(h, expect, a.id)).includes(note.id), "and on Ada's");
  },
  'records.note.add.ac10': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const o = await properties(h, expect);
    const rue = await property(h, expect, o, '12 Rue Royale');
    const seller = await companyLabel(h, expect, 'seller', o.kind);
    await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: rue.id, labelId: seller.id }, "Ada is the seller of '12 Rue Royale'");
    const note = await done(expect, rest(h, 'Sam'), R.NoteCreate, { recordIds: [rue.id, a.id], body: 'Viewing on Saturday.' }, "adding a note to '12 Rue Royale' linked to Ada");
    expect.ok((await noteIds(h, expect, rue.id)).includes(note.id), "the note shows on '12 Rue Royale'");
    expect.ok((await noteIds(h, expect, a.id)).includes(note.id), "and on Ada's timeline");
  },
  'records.note.add.ac8': async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const asked = await askFor(h, expect, 'Sam', 'Note that Ada wants a call on Friday', [{ tool: 'records.notes.create', input: { recordIds: [a.id], body: 'Ada wants a call on Friday.' } }], { context: { recordId: a.id } });
    expect.equal(callsOf(asked, 'records.notes.create').map((c) => c.ok), [true], `the note is added: ${JSON.stringify(asked.message.toolCalls)}`);
    const timeline = await done(expect, rest(h, 'Sam'), R.TimelineList, { recordId: a.id, types: ['note'] }, "reading Ada's timeline");
    const note = timeline.entries.find((e) => e.summary.includes('call on Friday'));
    expect.ok(note?.refId, "the note shows on Ada's timeline");
    await loggedByInApp(h, expect, note?.refId ?? '', 'Sam', 'adding the note');
  },
} satisfies Bindings;
