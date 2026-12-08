// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, RECORD_DATA, forbidden, invalid } from '@mados/record-core';
import { ToolError, defineTool, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { businessOf } from '../businesses.ts';
import { decide } from '../check.ts';
import { ADDRESSES, ADDRESSES_MANY, HOLDERS, type ContactInfo, checkDestination, checkDestinationKind, contactOf, holdersDnd, holdsDestination, primaryFor } from '../contacts.ts';
import { entriesFor, entriesForMany, hashOf, personMatch } from '../ledger.ts';
import { ChannelKind, Decision, Destination, Id, Instant, Purpose, jsonParam } from '../schemas.ts';
import { dbOf, subOf } from '../scope.ts';
import { loadScope, valueOf } from '../settings.ts';

const CHECKERS: readonly PrincipalKind[] = [...PRINCIPALS, 'live-ai-agent', 'workflow-ai-step'];
const SENDERS: readonly PrincipalKind[] = [...CHECKERS, 'provider', 'visitor'];

const CheckInput = z.object({
  contactId: Id.optional(),
  destination: jsonParam(Destination).optional(),
  channel: ChannelKind,
  purpose: Purpose,
  at: Instant.optional(),
});

export function checkTools(deps: { hashKey: string; now: () => number }): AnyTool[] {
  const common = {
    output: Decision,
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'view' },
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
  } as const;

  const check = defineTool({
    ...common,
    name: 'consent.check',
    title: 'Check a send against consent',
    description:
      'Whether a planned message or call to a Contact, or to a destination alone (an address no Contact holds), may go at a time (now when absent), and why not. Only Do Not Disturb on the Contact, the person’s opt-out (STOP, an unsubscribe, a complaint) and the carrier’s block after STOP stop it; nothing needs to be on file. A blocked send names the rule and how it is lifted. Nothing is sent.',
    input: CheckInput,
    principals: SENDERS,
    includes: [ADDRESSES, HOLDERS],
    examples: [
      { contactId: EXAMPLE_ID, channel: 'sms', purpose: 'marketing' },
      { contactId: EXAMPLE_ID, channel: 'call', purpose: 'informational:appointments' },
    ],
    handler: (input, context) => decide_(input, context),
  });

  const atDispatch = defineTool({
    ...common,
    name: 'consent.dispatch.check',
    title: 'Check a queued send against consent as it leaves',
    description:
      'For the dispatcher only: consent.check for a queued message right before it goes to its provider, by its destination and, when it names one, its Contact as the Contact is now. Nothing is sent.',
    input: CheckInput.extend({ destination: jsonParam(Destination) }),
    principals: ['system'],
    platformCalls: [ADDRESSES, HOLDERS],
    examples: [
      { destination: { phone: '+12025550143' }, channel: 'sms', purpose: 'marketing' },
      { destination: { phone: '+12025550143' }, contactId: EXAMPLE_ID, channel: 'sms', purpose: 'marketing' },
    ],
    handler: (input, context) => decide_(input, context, true),
  });

  async function decide_(input: z.output<typeof CheckInput>, context: ToolContext, leaving = false): Promise<z.input<typeof Decision>> {
    const db = dbOf(context);
    const place = subOf(context.tenant);
    if (input.contactId === undefined && input.destination === undefined) {
      throw invalid('contactId', 'Name the Contact, or the destination alone for a send to an address no Contact holds.');
    }
    if (context.tenant.principal.kind === 'visitor' && input.contactId !== undefined) throw forbidden('A recipient’s page checks its own address, not a Contact.');
    const named = input.contactId === undefined ? null : await contactOf(context, input.contactId, ADDRESSES);
    const contact = leaving && named !== null && input.destination !== undefined && !holdsDestination(named, input.destination) ? null : named;
    const at = input.at === undefined ? deps.now() : Date.parse(input.at);
    const destination = input.destination ?? (contact ? primaryFor(contact, input.channel) : null);
    if (input.destination) {
      if (contact) checkDestination(contact, input.destination, input.channel);
      else checkDestinationKind(input.destination, input.channel);
    }
    const hash = destination ? hashOf(deps.hashKey, destination) : null;
    const business = await businessOf(db, place.accountId, place.subAccountId);
    const until = new Date(at).toISOString();
    const entries = business.stored ? await entriesFor(db, place.accountId, business.id, personMatch(deps.hashKey, contact, destination), until) : [];
    const settings = await loadScope(db, place);
    const holders = contact === null && destination !== null && context.tenant.principal.kind !== 'visitor' ? await holdersDnd(context, destination) : [];
    return decide(
      { business, contact, holdersDnd: holders, destination, hash, entries, informationalSpan: valueOf<boolean>(settings, 'informationalOptOutsSpanChannels') === true },
      { channel: input.channel, purpose: input.purpose, at },
    );
  }

  const many = defineTool({
    ...common,
    name: 'consent.check.many',
    title: 'Check a send to many Contacts against consent',
    description:
      'consent.check for up to 1,000 Contacts at once, by each one\'s own primary address for the Channel: whether the planned message or call may go to each at a time (now when absent), and why not. A Contact the caller may not see, or in the trash, is left out of the answer. Nothing is sent.',
    input: z.object({ contactIds: z.array(Id).min(1).max(1000), channel: ChannelKind, purpose: Purpose, at: Instant.optional() }),
    output: z.object({ decisions: z.array(Decision.extend({ contactId: Id })) }),
    principals: CHECKERS,
    includes: [ADDRESSES_MANY],
    examples: [{ contactIds: [EXAMPLE_ID], channel: 'email', purpose: 'marketing' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const read = await context.tools.call(ADDRESSES_MANY, { ids: input.contactIds });
      if (!read.ok) throw new ToolError(read.error);
      const contacts = ((read.data as { contacts: ContactInfo[] }).contacts ?? []).map((c) => ({ ...c, phones: c.phones ?? [], emails: c.emails ?? [], handles: c.handles ?? [], dnd: c.dnd ?? [] }));
      const at = input.at === undefined ? deps.now() : Date.parse(input.at);
      const business = await businessOf(db, place.accountId, place.subAccountId);
      const settings = await loadScope(db, place);
      const span = valueOf<boolean>(settings, 'informationalOptOutsSpanChannels') === true;
      const destinations = contacts.map((c) => primaryFor(c, input.channel));
      const entries = business.stored
        ? await entriesForMany(db, place.accountId, business.id, contacts.map((c, i) => personMatch(deps.hashKey, c, destinations[i] ?? null)), new Date(at).toISOString())
        : contacts.map(() => []);
      return {
        decisions: contacts.map((contact, i) => {
          const destination = destinations[i] ?? null;
          const hash = destination ? hashOf(deps.hashKey, destination) : null;
          return { contactId: contact.id, ...decide({ business, contact, holdersDnd: [], destination, hash, entries: entries[i] ?? [], informationalSpan: span }, { channel: input.channel, purpose: input.purpose, at }) };
        }),
      };
    },
  });

  return [check, atDispatch, many];
}
