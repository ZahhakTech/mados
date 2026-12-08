// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { book, calendar, freshDay, getBooking, hours, instant, oneUser, release, workHours, WEEKDAYS } from '../_support/calendars.ts';
import { c, doc } from '../builder/helpers.ts';
import { funded } from '../_support/email.ts';
import { ACME_ADMIN } from '../_support/money.ts';
import { P, tokenOf } from '../_support/payments.ts';
import {
  CAST_TOOLS,
  DRAFT_TOOLS,
  RUN_TOOLS,
  W,
  ada,
  call,
  done,
  draft,
  get,
  key,
  live,
  loggedByWorkflow,
  manual,
  mentions,
  outputOf,
  poll,
  refused,
  rest,
  run,
  save,
  unchanged,
  type Step,
} from '../_support/workflows.ts';

export const uses: BindingFile['uses'] = {
  'workflows.action.tool.ac1': [
    ...RUN_TOOLS,
    ...CAST_TOOLS,
    'calendars.create',
    'calendars.schedules.set',
    'calendars.bookings.create',
    'calendars.bookings.get',
    'calendars.bookings.update',
    'calendars.bookings.cancel',
  ],
  'workflows.action.tool.ac2': [...DRAFT_TOOLS],
  'workflows.action.tool.ac3': [...DRAFT_TOOLS, 'workflows.publish'],
  'workflows.action.tool.ac4': [
    ...RUN_TOOLS,
    ...CAST_TOOLS,
    'payments.documents.templates.create',
    'payments.documents.create',
    'payments.documents.send',
    'payments.documents.get',
    'payments.documents.open',
    'wallet.topups.create',
    'conversations.send',
  ],
};

export default {
  'workflows.action.tool.ac1': async ({ h, expect }) => {
    try {
      await workHours(h, expect, 'Sam', hours('Europe/London', WEEKDAYS, [['09:00', '17:00']]));
      const cal = await calendar(h, expect, 'Consultation', { assignment: oneUser(h, 'Sam') });
      const a = await ada(h, expect);
      const booking = await book(h, expect, { calendarId: cal.id, contactId: a.id, start: instant(freshDay(1), '10:00', 'Europe/London') }, "booking Ada's consultation");
      const step: Step = { id: key('tool'), kind: 'tool', tool: 'calendars.bookings.update', input: { id: booking.id, status: 'confirmed' } };
      const wf = await live(h, expect, 'Confirm appointments', manual([step]));
      expect.equal((await run(h, expect, wf.id, a.id)).status, 'finished', 'Ada passes the step');
      expect.equal((await getBooking(h, expect, booking.id)).status, 'confirmed', 'the appointment is confirmed');
      await loggedByWorkflow(h, expect, booking.id, wf.id, 'Sam', 'the status change');
    } finally {
      await release(h);
    }
  },

  'workflows.action.tool.ac2': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'Clean up', manual([]));
    const erase: Step = { id: key('erase'), kind: 'tool', tool: 'contacts.erase', input: { id: '{{record.id}}' } };
    const message = refused(expect, await call(rest(h, 'Sam'), W.WorkflowUpdate, { id: wf.id, definition: manual([erase]) }), 'invalid_input', 'saving an erase step through REST', 'definition.steps.0.tool');
    mentions(expect, message, ['workflow'], 'the error says that tool cannot run in a workflow');
    await unchanged(h, expect, wf, 'nothing changes');
  },

  'workflows.action.tool.ac3': async ({ h, expect }) => {
    const step: Step = { id: key('tool'), kind: 'tool', tool: 'tasks.create', input: { title: 'Call {{record.firstName}}', recordIds: ['{{record.id}}'], dueAt: '{{record.city}}' } };
    const wf = await draft(h, expect, 'Call back', manual([]));
    const saved = await save(h, expect, wf.id, manual([step]));
    const message = refused(expect, await call(rest(h, 'Sam'), W.WorkflowPublish, { id: wf.id }), 'invalid_input', 'publishing a step that maps City into a date', `steps.${step.id}`);
    mentions(expect, message, ['dueAt'], 'the error names the input');
    await unchanged(h, expect, saved, 'no version is made');
    expect.equal((await get(h, expect, wf.id)).liveVersion, null, 'it has no version');
  },

  'workflows.action.tool.ac4': async ({ h, expect }) => {
    const title = `Service agreement ${key('t')}`;
    const body = { ...doc('print', [c('heading', { text: 'Service agreement for {{contact.first_name}}' }), c('text', { text: 'The work starts on the first Monday after signing.' }), c('signature', { signer: 'Client' })]), kind: 'print' as const };
    const template = await done(expect, rest(h, ACME_ADMIN), P.DocumentTemplateCreate, { title, body }, "making the 'Service agreement' template");
    await funded(h, expect);
    const a = await ada(h, expect);
    const make: Step = { id: key('make'), kind: 'tool', tool: 'payments.documents.create', input: { templateId: template.id, contactId: '{{record.id}}' } };
    const send: Step = { id: key('send'), kind: 'tool', tool: 'payments.documents.send', input: { ids: [`{{steps.${make.id}.id}}`], channels: ['email'] } };
    const wf = await live(h, expect, 'Send the agreement', manual([make, send]));
    const mark = h.fakes.email.sent.length;
    const e = await run(h, expect, wf.id, a.id);
    const steps = e.log.filter((l) => l.stepId !== null);
    expect.equal([e.status, steps.map((l) => [l.stepId, l.outcome])], ['finished', [[make.id, 'done'], [send.id, 'done']]], `Ada passes both steps: ${JSON.stringify(steps.map((l) => [l.stepId, l.outcome, l.reason]))}`);
    const made = P.DocumentCreate.output.parse(outputOf(expect, e, make.id, 'the step that makes the document'));
    const sent = P.DocumentSend.output.parse(outputOf(expect, e, send.id, 'the step that sends it'));
    expect.equal(sent.documents.map((d) => d.id), [made.id], "the later step sent the document by the first step's id");
    const now = await done(expect, rest(h, 'Sam'), P.DocumentGet, { id: made.id }, 'reading the document');
    const hers = now.recipients.find((r) => r.contactId === a.id);
    expect.equal([now.title, now.templateId, now.status, hers?.role, hers?.status], [title, template.id, 'sent', 'signer', 'sent'], "the 'Service agreement' is sent to Ada as its signer");
    const link = hers?.url ?? '';
    expect.ok(link !== '', 'Ada has her own link to it');
    await poll(async () => {
      await h.engine?.settle();
      await h.dispatch?.settle();
      return h.fakes.email.sent.slice(mark).some((m) => m.to.includes(a.email ?? '') && `${m.text ?? ''} ${m.html ?? ''}`.includes(link)) ? true : null;
    }, "Ada's own link to the document in her email", 30_000);
    const visitor = h.visitor({ address: '203.0.113.9', userAgent: 'Mozilla/5.0 (Macintosh) Safari/605', subAccount: 'Acme', brand: 'Harbor Digital' }).driver;
    const page = await done(expect, visitor, P.DocumentOpen, { token: tokenOf(link) }, 'Ada opening her link');
    expect.equal([page.document.id, page.you.contactId, page.you.role, page.you.yourTurn, page.pdfBase64 !== null], [made.id, a.id, 'signer', true, true], 'Ada gets the document to sign');
  },

  'workflows.action.tool.ac5': async ({ h, expect }) => {
    const all = await done(expect, rest(h, 'Sam'), W.ToolsList, {}, 'listing the tools a step may call');
    expect.ok(all.tools.length > 0, 'the picker lists tools');
    expect.ok(!all.tools.some((t) => t.name === 'contacts.erase'), 'erasing data is never one of them');
    expect.ok(all.tools.some((t) => t.name === 'records.tags.add'), 'tools workflows may call, such as adding a tag, are listed');
    expect.ok(all.tools.every((t) => t.name !== '' && t.description !== ''), 'each by its name and one line');
    expect.equal(all.tools.filter((t) => t.input !== undefined).map((t) => t.name), [], 'the whole list carries no inputs: they come for the tools asked for');
    const names = ['records.tags.add', ...all.tools.map((t) => t.name).filter((n) => n !== 'records.tags.add').slice(0, 4)];
    const asked = await done(expect, rest(h, 'Sam'), W.ToolsList, { names: [...names, 'contacts.erase'] }, 'asking for five tools by name, and for one closed to workflows');
    expect.equal(asked.tools.map((t) => t.name).sort(), [...names].sort(), 'the tools asked for are answered, and the closed one is left out');
    expect.ok(asked.tools.every((t) => t.input !== undefined && t.input !== null), 'each with its inputs');
    const searched = await done(expect, rest(h, 'Sam'), W.ToolsList, { q: 'erase' }, 'searching the tools');
    expect.ok(!searched.tools.some((t) => t.name === 'contacts.erase'), 'a search finds no tool closed to workflows');
  },
} satisfies Bindings;
