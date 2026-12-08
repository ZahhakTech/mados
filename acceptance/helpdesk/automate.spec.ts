// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { TICKET_TRIGGERS as TT } from '../contracts/helpdesk.ts';
import { ACCOUNT_TOOLS, TEXTED_TOOLS, V, asWritten, channelAccount, entriesOf, smsTo } from '../_support/messaging.ts';
import { USER, W, addTag, done, enrolled, enrollmentsOf, key, mentions, rest, settle, sms, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, listening, quiet, refusedTrigger, viewOnlyAddsTrigger } from '../workflows/helpers-triggers.ts';
import { TICKET_TOOLS, ticketFor } from './helpers.ts';
import { ADMIN, passTo } from '../_support/steps.ts';
import { allDay } from '../_support/calendars.ts';
import { talker } from '../conversations/people.ts';

const OPEN = [...LISTEN_TOOLS, ...TEXTED_TOOLS, ...TICKET_TOOLS];

export const uses: BindingFile['uses'] = {
  'helpdesk.ticket.automate.ac1': [...OPEN, ...ACCOUNT_TOOLS, 'conversations.send'],
  'helpdesk.ticket.automate.ac2': ['workflows.create', 'workflows.get'],
  'helpdesk.ticket.automate.ac3': ['workflows.create', 'workflows.get'],
  'helpdesk.ticket.automate.ac4': [...OPEN, 'tickets.update', 'tickets.get', 'records.tags.add'],
  'helpdesk.ticket.automate.ac5': [...OPEN, 'tickets.update'],
  'helpdesk.ticket.automate.ac6': [...OPEN, 'sla-policies.set', 'tickets.update', 'tickets.get'],
};

export default {
  'helpdesk.ticket.automate.ac1': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, 'Acme main number');
    const text = `We have your Ticket ${key('t')}`;
    const wf = await listening(h, expect, 'Ticket received', trigger(TT.opened), [sms(text, main.id)]);
    const { contact, conversation } = await talker(h, expect);
    const mark = h.fakes.sms.sent.length;
    const opened = await done(expect, rest(h, USER), V.TicketCreate, { conversationId: conversation.id }, "opening a Ticket from Ada's conversation");
    const started = await enrolled(h, expect, wf.id, opened.id, 'the Ticket enrolled');
    expect.equal(started.record, { kind: 'ticket', id: opened.id }, 'the Ticket is the enrolled Record');
    await settle(h, expect, started.id, (e) => e.status !== 'active', 'its Enrollment to finish');
    const toAda = smsTo(h, mark, contact.phone ?? '');
    expect.equal(toAda.map((m) => asWritten(m.body, { first: true })), [text], 'Ada gets the text');
    const inThread = (await entriesOf(h, expect, conversation.id)).filter((m) => m.direction === 'outbound' && asWritten(m.body ?? '', { first: true }) === text);
    expect.equal(inThread.length, 1, 'in that same conversation');
  },

  'helpdesk.ticket.automate.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Urgent escalation', trigger(TT.priorityChanged, { priority: 'urgent' }));
  },

  'helpdesk.ticket.automate.ac3': async ({ h, expect }) => {
    const { triggers } = await done(expect, rest(h, USER), W.TriggersList, { kinds: [TT.priorityChanged] }, 'reading the Ticket priority trigger in the catalogue');
    const kind = triggers.find((t) => t.kind === TT.priorityChanged);
    expect.ok(kind?.options?.some((o) => o.name === 'priority'), `the catalogue has the Ticket priority trigger with a priority filter, got ${JSON.stringify(kind)}`);
    const text = await refusedTrigger(h, expect, 'Urgent escalation', trigger(TT.priorityChanged, { priority: 'critical' }));
    mentions(expect, text, ['priority'], 'the error names the trigger filter');
  },

  'helpdesk.ticket.automate.ac4': async ({ h, expect }) => {
    const tag = `escalated ${key('e')}`;
    const wf = await listening(h, expect, 'Urgent escalation', trigger(TT.priorityChanged, { priority: 'urgent' }), [addTag(tag)]);
    const { ticket } = await ticketFor(h, expect);
    await done(expect, rest(h, USER), V.TicketUpdate, { id: ticket.id, priority: 'urgent' }, "setting Ada's Ticket to urgent");
    const started = await enrolled(h, expect, wf.id, ticket.id, 'the Ticket enrolled');
    await settle(h, expect, started.id, (e) => e.status !== 'active', 'its Enrollment to finish');
    const now = await done(expect, rest(h, USER), V.TicketGet, { id: ticket.id }, 'reading the Ticket');
    expect.ok(now.tags?.includes(tag), `the Ticket is tagged '${tag}', got ${JSON.stringify(now.tags)}`);
  },

  'helpdesk.ticket.automate.ac5': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Solved follow-up', trigger(TT.statusChanged, { status: 'solved' }));
    const { ticket } = await ticketFor(h, expect);
    const sam = rest(h, USER);
    await done(expect, sam, V.TicketUpdate, { id: ticket.id, status: 'waiting' }, "Ada's Ticket waits on the Contact");
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, ticket.id)).length, 0, 'waiting does not enrol it');
    await done(expect, sam, V.TicketUpdate, { id: ticket.id, status: 'solved' }, 'then it is solved');
    await enrolled(h, expect, wf.id, ticket.id, 'the Ticket enrolled after the solve');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, ticket.id)).length, 1, 'it is enrolled once');
  },
  'helpdesk.ticket.automate.ac6': async ({ h, expect }) => {
    await done(expect, rest(h, ADMIN), V.SlaSet, { hours: allDay('UTC'), tickets: [{ priority: 'high', responseMinutes: 60, resolutionMinutes: null }] }, 'a first response within an hour for high priority');
    const wf = await listening(h, expect, 'Missed response', trigger(TT.slaMissed, { target: 'response' }), [addTag(`missed ${key('m')}`)]);
    const { ticket } = await ticketFor(h, expect);
    const high = await done(expect, rest(h, USER), V.TicketUpdate, { id: ticket.id, priority: 'high' }, "making Ada's Ticket high priority");
    const due = high.sla.response.dueAt;
    expect.ok(due, `Ada's Ticket has a response due time, got ${JSON.stringify(high.sla)}`);
    await quiet(2_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, ticket.id)).length, 0, 'nothing enrols before the due time');
    await passTo(h, Date.parse(due ?? '') + 60_000);
    await enrolled(h, expect, wf.id, ticket.id, 'the Ticket enrolled once its response due time passed');
    await passTo(h, Date.parse(due ?? '') + 3 * 3_600_000);
    await quiet(2_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, ticket.id)).length, 1, 'the Ticket is enrolled once');
  },
} satisfies Bindings;
