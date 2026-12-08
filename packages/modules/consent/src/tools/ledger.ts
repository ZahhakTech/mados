// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, RECORD_DATA, addRecordFile, findRecords, forbidden, holdRecords, invalid, json, seenIds, type FilePut } from '@mados/record-core';
import { hiddenAddresses } from '@mados/shared';
import { ToolError, defineTool, uuidv7, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { businessOf, storedBusinessOf, type Business } from '../businesses.ts';
import { channelOf, sameChannel } from '../channels.ts';
import { checkDestination, checkDestinationKind, contactOf, destinationsOf, primaryFor, requireContact, wasErased, type ContactInfo } from '../contacts.ts';
import {
  CHANNEL_HANDLERS,
  CONFIRMATION_REQUESTED,
  ENTRY_COLUMNS,
  ENTRY_FROM,
  ENTRY_KIND,
  appendEntry,
  carrierBlock,
  confirmEntry,
  confirmationSubject,
  contactEntries,
  entriesFor,
  entryOut,
  entrySeen,
  hashOf,
  isOwnAct,
  isWritten,
  personMatch,
  standingWithdrawal,
  stateSeen,
  statesOf,
  withdrawalCovers,
  NO_EVIDENCE,
  type EntryRow,
  type LedgerSight,
  type NewEntry,
} from '../ledger.ts';
import {
  ChannelKind,
  ConsentState,
  Destination,
  EvidenceInput,
  Id,
  Instant,
  LedgerEntry,
  PageInput,
  Purpose,
  TimeZone,
  jsonParam,
  type Destination as DestinationValue,
  type Evidence,
} from '../schemas.ts';
import { dbOf, principalOf, rows, subOf, type SubPlace } from '../scope.ts';
import { emailMeaning, ownWords, replyMeaning, startsWithOptOut, type ReplyMeaning } from '../words.ts';
import { loadScope, valueOf, type SettingName } from '../settings.ts';

const RECORDERS: readonly PrincipalKind[] = ['user', 'workflow', 'app', 'import', 'provider', 'visitor', 'live-ai-agent'];
const WITHDRAWERS: readonly PrincipalKind[] = [...PRINCIPALS, 'live-ai-agent', 'workflow-ai-step', 'import', 'provider', 'visitor'];
const VISITOR_METHODS = new Set(['unsubscribe-link', 'preferences']);
const VISITOR_CALLERS = new Set(['email.unsubscribe', 'email.preferences.update']);
const READERS: readonly PrincipalKind[] = [...PRINCIPALS, 'live-ai-agent', 'workflow-ai-step'];

const RecordKind = z.enum(['consent', 'carrier-unblock']);

export interface LedgerDeps {
  hashKey: string;
  files: FilePut;
  now: () => number;
}

function timeZoneOf(contact: ContactInfo | null, given: string | undefined): string {
  return given ?? contact?.timeZone ?? 'UTC';
}

function atOf(given: string | undefined, now: number): string {
  if (given === undefined) return new Date(now).toISOString();
  if (Date.parse(given) > now + 1000) throw invalid('at', 'The time it happened cannot be in the future.');
  return new Date(Date.parse(given)).toISOString();
}

async function informationalSpan(db: ClientBase, place: SubPlace): Promise<boolean> {
  return valueOf<boolean>(await loadScope(db, place), 'informationalOptOutsSpanChannels') === true;
}

const DOUBLE_OPT_IN: Record<string, SettingName> = { sms: 'doubleOptIn.sms', mms: 'doubleOptIn.sms', email: 'doubleOptIn.email', whatsapp: 'doubleOptIn.whatsapp' };

function logEntry(context: ToolContext, row: NewEntry): void {
  context.activity.change({
    recordKind: ENTRY_KIND,
    recordId: row.id,
    before: null,
    after: json({ kind: row.kind, sendingBusinessId: row.sendingBusinessId, contactId: row.contactId, channel: row.channel, purpose: row.purpose, source: row.source, at: row.at }),
    versionBefore: null,
    versionAfter: 1,
  });
}

async function contactFor(context: ToolContext, db: ClientBase, place: SubPlace, id: string, destinationGiven: boolean): Promise<ContactInfo | null> {
  if (context.tenant.principal.kind === 'provider' && destinationGiven) {
    await requireContact(context, db, place, id);
    return null;
  }
  return contactOf(context, id);
}

async function ledgerSight(context: ToolContext, db: ClientBase, place: SubPlace, contactIds: Iterable<string | null>): Promise<LedgerSight> {
  const ids = [...new Set([...contactIds].filter((id): id is string => id !== null))];
  const contacts = [...(await findRecords(db, place, ids)).values()].filter((r) => r.kind === 'contact');
  return { hidden: hiddenAddresses(context.visibility.hiddenFields), seen: await seenIds(context, place, contacts) };
}

async function asSeen(context: ToolContext, db: ClientBase, place: SubPlace, entries: readonly LedgerEntry[], states: readonly ConsentState[] = []): Promise<{ entries: LedgerEntry[]; states: ConsentState[] }> {
  const sight = await ledgerSight(context, db, place, [...entries, ...states].map((e) => e.contactId));
  return { entries: entries.map((e) => entrySeen(e, sight)), states: states.map((s) => stateSeen(s, sight)) };
}

async function entryAsSeen(context: ToolContext, db: ClientBase, place: SubPlace, entry: LedgerEntry): Promise<LedgerEntry> {
  const [seen] = (await asSeen(context, db, place, [entry])).entries;
  if (!seen) throw new Error('an entry was lost on its way out');
  return seen;
}

export async function readBack(db: ClientBase, accountId: string, id: string): Promise<EntryRow> {
  const [row] = await rows<EntryRow>(db, `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE e.account_id = $1 AND e.id = $2`, [accountId, id]);
  if (!row) throw new Error(`the entry ${id} was not kept`);
  return row;
}

interface Withdrawal {
  kind: 'withdrawal' | 'carrier-block';
  destination: DestinationValue;
  contactId: string | null;
  channel: string | null;
  purpose: string | null;
  method: string;
  words: string | null;
  note: string | null;
  at: string;
  timeZone: string;
}

const WORDS_KEPT = 160;

function keptWords(channel: string | null, words: string | null): string | null {
  if (words === null) return null;
  return (channel !== null && sameChannel(channel, 'email') ? ownWords(words) : words).slice(0, WORDS_KEPT);
}

async function addWithdrawalWith(
  deps: LedgerDeps,
  context: ToolContext,
  db: ClientBase,
  place: SubPlace,
  w: Withdrawal,
): Promise<{ standing: EntryRow; entry?: never; hash?: never; business?: never } | { standing: null; entry: NewEntry; hash: string; business: Business }> {
  const hash = hashOf(deps.hashKey, w.destination);
  const business = await storedBusinessOf(db, place.accountId, place.subAccountId);
  if (w.kind === 'carrier-block') {
    const standing = carrierBlock(await entriesFor(db, place.accountId, business.id, { hashes: [hash], contactId: null }), hash);
    if (standing) {
      context.activity.event({ type: 'consent.kept', schemaVersion: 1, data: { entryId: standing.id, kind: w.kind, sendingBusinessId: business.id } });
      return { standing };
    }
  }
  const entry: NewEntry = {
    id: uuidv7(),
    accountId: place.accountId,
    sendingBusinessId: business.id,
    recordedIn: place.subAccountId,
    contactId: w.contactId,
    kind: w.kind,
    destination: w.destination,
    hash,
    channel: w.channel,
    purpose: w.purpose,
    written: false,
    awaitingConfirmation: false,
    source: w.method,
    wording: null,
    wordingVersion: null,
    words: keptWords(w.channel, w.words),
    evidence: {},
    note: w.note,
    at: w.at,
    timeZone: w.timeZone,
    recordedBy: principalOf(context),
    copyOf: null,
  };
  await appendEntry(db, entry);
  logEntry(context, entry);
  return { standing: null, entry, hash, business };
}

function journaled(e: NewEntry) {
  return {
    id: e.id,
    sendingBusinessId: e.sendingBusinessId,
    recordedIn: e.recordedIn,
    contactId: e.contactId,
    kind: e.kind,
    destinationHash: e.hash,
    channel: e.channel,
    purpose: e.purpose,
    source: e.source,
    at: e.at,
    timeZone: e.timeZone,
    recordedByKind: e.recordedBy.kind,
    recordedById: e.recordedBy.id,
    copyOf: e.copyOf,
  };
}

export function ledgerTools(deps: LedgerDeps): AnyTool[] {
  const addWithdrawal = (context: ToolContext, db: ClientBase, place: SubPlace, w: Withdrawal) => addWithdrawalWith(deps, context, db, place, w);

  const record = defineTool({
    name: 'consent.record',
    calls: ['conversations.send'],
    title: 'Record consent',
    description:
      'Records a Contact’s consent (or, from a hosted page’s consent box, a destination’s) for a Channel and Purpose with the exact wording shown, how it was given and its evidence; under double opt-in it sends the Sending business’s configured confirmation request (consent-settings), never the caller’s text; and, from a Channel’s own reply handler only, the person’s START that lifts a carrier’s block. Entries are added, never edited; answer a mistake with consent.withdraw. Agents never record consent for a person. Consent "given to staff" never lifts the person’s own opt-out.',
    input: z.object({
      contactId: Id.optional(),
      kind: RecordKind.default('consent'),
      destination: Destination.optional(),
      channel: ChannelKind.optional(),
      purpose: Purpose.optional(),
      source: z.string().trim().min(1).optional(),
      wording: z.string().trim().min(1).optional(),
      wordingVersion: z.string().optional(),
      words: z.string().optional(),
      evidence: EvidenceInput.optional(),
      note: z.string().optional(),
      at: Instant.optional(),
      timeZone: TimeZone.optional(),
      doubleOptIn: z.boolean().optional(),
    }),
    output: LedgerEntry,
    scope: 'sub-account',
    tables: ['consent_entries', 'sending_businesses'],
    actionClass: 'compensatable',
    undo: { none: 'The ledger is append-only: record a withdrawal with consent.withdraw instead.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    includes: [DND_BY_PERSON],
    principals: RECORDERS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    examples: [
      { contactId: EXAMPLE_ID, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: 'Yes, text me offers.' },
      { contactId: EXAMPLE_ID, channel: 'email', purpose: 'informational:receipts', source: 'checkout', wording: 'Email me my receipts.' },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const now = deps.now();
      const consent = input.kind === 'consent';
      const problems: { path: string; message: string }[] = [];
      if (consent && input.channel === undefined) problems.push({ path: 'channel', message: 'Name the Channel the consent is for.' });
      if (consent && input.purpose === undefined) problems.push({ path: 'purpose', message: 'Name the Purpose the consent is for: marketing, or an informational category.' });
      if (consent && input.wording === undefined) problems.push({ path: 'wording', message: 'Give the exact wording the person was shown or sent: consent is recorded with its wording.' });
      if (input.source === undefined) problems.push({ path: 'source', message: 'Say how it was given (the source), such as web-form, signed-form, keyword, staff or checkout.' });
      if (problems.length) throw new ToolError({ code: 'invalid_input', message: `Missing evidence: ${problems.map((p) => p.path).join(', ')}. ${problems.map((p) => p.message).join(' ')}`, fields: problems });
      const unblock = input.kind === 'carrier-unblock';
      const recorder = context.tenant.principal.kind;
      if (unblock && !CHANNEL_HANDLERS.includes(recorder)) {
        throw forbidden("Only the person's own START reply lifts the carrier's block; it is recorded when the reply arrives.");
      }
      const source = input.source ?? '';
      if (recorder === 'visitor') {
        if ((context.via ?? []).length === 0) throw forbidden('A visitor records consent only through the page that shows the consent box.');
        const own =
          consent && input.contactId === undefined && input.destination !== undefined && source === 'web-form' && input.evidence?.pageUrl !== undefined && input.at === undefined;
        if (!own) throw forbidden('A consent box on a page records only its own consent: for the destination typed on it, as a web form, with the page as evidence.');
      } else if (input.contactId === undefined) {
        throw invalid('contactId', 'Name the Contact the consent is for.');
      }
      if (recorder === 'live-ai-agent') {
        const request = consent && input.doubleOptIn === true && input.destination === undefined && input.at === undefined && input.evidence === undefined;
        if (!request) throw forbidden("Agents never record consent for a person. A Live AI agent may only send the business's confirmation request (doubleOptIn), and consent counts once the person answers it.");
      }
      const at = atOf(input.at, now);

      if (consent && input.contactId !== undefined) await holdRecords(db, place, [input.contactId]);
      const contact = input.contactId === undefined ? null : await contactFor(context, db, place, input.contactId, input.destination !== undefined);
      const channel = input.channel ?? (unblock ? 'sms' : null);
      const destination = input.destination ?? (contact ? primaryFor(contact, channel) : null);
      if (!destination) throw invalid('destination', `The Contact has no ${channel === 'email' ? 'email address' : 'phone number or email'} for this.`);
      if (unblock && !('phone' in destination)) throw invalid('destination', "A carrier's block is lifted for a phone number.");
      if (input.destination) {
        if (contact) checkDestination(contact, input.destination, channel);
        else checkDestinationKind(input.destination, channel);
      }
      const hash = hashOf(deps.hashKey, destination);
      const business = await storedBusinessOf(db, place.accountId, place.subAccountId);
      const settings = await loadScope(db, place);

      const optInSetting = channel === null ? undefined : DOUBLE_OPT_IN[channel];
      const doubleOptIn = consent && (input.doubleOptIn ?? (optInSetting !== undefined && valueOf<boolean>(settings, optInSetting) === true));
      const request = valueOf<string>(settings, 'confirmationRequest').replaceAll('{business}', business.name);

      const claimsThePerson = source === 'staff' || (source === 'keyword' && !isOwnAct({ source, recordedByKind: recorder, confirmed: doubleOptIn }));
      if (consent && claimsThePerson && channel !== null && input.purpose !== undefined) {
        const entries = await entriesFor(db, place.accountId, business.id, personMatch(deps.hashKey, contact, destination, input.contactId), at);
        const asked = { channel, purpose: input.purpose, informationalSpan: valueOf<boolean>(settings, 'informationalOptOutsSpanChannels') === true };
        if (standingWithdrawal(entries, asked)) {
          throw invalid(
            'source',
            'The person withdrew this consent; only their own act lifts it: a form they fill in or sign, or a keyword reply as the Channel receives it or as they confirm it. Consent recorded by staff, or a keyword a User records, does not.',
          );
        }
      }
      const evidence: Partial<Evidence> = {
        pageUrl: input.evidence?.pageUrl ?? null,
        ipAddress: input.evidence?.ipAddress ?? null,
        userAgent: input.evidence?.userAgent ?? null,
        reply: input.evidence?.reply ?? null,
        recordingFileId: input.evidence?.recordingFileId ?? null,
        confirmation: doubleOptIn ? { requestedAt: new Date(now).toISOString(), requestWording: request, confirmedAt: null, reply: null } : null,
      };
      const entry: NewEntry = {
        id: uuidv7(),
        accountId: place.accountId,
        sendingBusinessId: business.id,
        recordedIn: place.subAccountId,
        contactId: input.contactId ?? null,
        kind: input.kind,
        destination,
        hash,
        channel,
        purpose: input.purpose ?? null,
        written: consent && !doubleOptIn && isWritten(source, false),
        awaitingConfirmation: doubleOptIn,
        source,
        wording: input.wording ?? null,
        wordingVersion: input.wordingVersion ?? null,
        words: input.words ?? null,
        evidence,
        note: input.note ?? null,
        at,
        timeZone: timeZoneOf(contact, input.timeZone),
        recordedBy: principalOf(context),
        copyOf: null,
      };
      await appendEntry(db, entry);
      logEntry(context, entry);
      context.activity.event({
        type: 'consent.recorded',
        schemaVersion: 1,
        ...(input.contactId ? { recordKind: 'contact', recordId: input.contactId } : {}),
        data: { entryId: entry.id, kind: entry.kind, channel, purpose: entry.purpose, sendingBusinessId: business.id },
      });

      if (input.kind === 'carrier-unblock' && input.contactId !== undefined) {
        const off = await context.tools.call(DND_BY_PERSON, { id: input.contactId, channels: ['sms'], on: false });
        if (!off.ok) throw new ToolError(off.error);
      }

      if (doubleOptIn && channel !== null && recorder === 'visitor') {
        context.activity.event({ type: CONFIRMATION_REQUESTED, schemaVersion: 1, recordKind: 'consent-entry', recordId: entry.id, data: { entryId: entry.id } });
      }
      if (doubleOptIn && channel !== null && recorder !== 'visitor') {
        const sent = await context.tools.call('conversations.send', {
          ...(input.contactId ? { contactId: input.contactId } : {}),
          channel,
          ...('phone' in destination ? { to: destination.phone } : 'email' in destination ? { to: destination.email } : {}),
          ...(channel === 'email' ? { subject: confirmationSubject(business.name), system: {} } : {}),
          body: request,
          purpose: 'informational:consent-confirmation',
        });
        if (!sent.ok) throw new ToolError(sent.error);
      }
      return entryAsSeen(context, db, place, entryOut(await readBack(db, place.accountId, entry.id)));
    },
  });

  const withdraw = defineTool({
    name: 'consent.withdraw',
    title: 'Record a withdrawal or opt-out',
    description:
      'Records that a person withdrew consent, however they asked: an opt-out word, a spoken request, an email reply, a request to staff, an unsubscribe link, a complaint, or the carrier’s block after STOP. It covers the Channel it names, or every Channel when it names none, takes effect before the next send and cannot be undone.',
    input: z.object({
      contactId: Id.optional(),
      destination: Destination.optional(),
      kind: z.enum(['opt-out', 'carrier-block']).default('opt-out'),
      channel: ChannelKind.optional(),
      purpose: Purpose.optional(),
      everyPurpose: z.literal(true).optional(),
      method: z.string().trim().min(1).optional(),
      words: z.string().optional(),
      note: z.string().optional(),
      at: Instant.optional(),
      timeZone: TimeZone.optional(),
    }),
    output: z.object({ entry: LedgerEntry, states: z.array(ConsentState) }),
    includes: [DND_BY_PERSON],
    scope: 'sub-account',
    tables: ['consent_entries', 'sending_businesses'],
    actionClass: 'irreversible',
    undo: { none: 'Only the person’s own act lifts a withdrawal: a form they fill in or sign, a keyword reply, or START for a carrier’s block.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    principals: WITHDRAWERS,
    history: true,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    examples: [
      { contactId: EXAMPLE_ID, channel: 'sms', method: 'keyword', words: 'STOP' },
      { destination: { phone: '+14155550100' }, channel: 'call', method: 'staff-request' },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const now = deps.now();
      if (input.method === undefined) {
        throw invalid('method', 'Say how the person asked (the method): keyword, spoken, email-reply, staff-request, unsubscribe-link, preferences, complaint or carrier. Any of them counts.');
      }
      if (input.contactId === undefined && input.destination === undefined) throw invalid('contactId', 'Name the Contact or the destination the withdrawal is for.');
      if (context.tenant.principal.kind === 'visitor') {
        const caller = (context.via ?? []).at(-1);
        if (caller === undefined || !VISITOR_CALLERS.has(caller)) {
          throw forbidden('A visitor withdraws consent only through an unsubscribe link or a preferences page.');
        }
        const own =
          input.contactId === undefined &&
          input.destination !== undefined &&
          'email' in input.destination &&
          input.kind === 'opt-out' &&
          input.channel === 'email' &&
          VISITOR_METHODS.has(input.method);
        if (!own) throw forbidden('An unsubscribe link or preferences page withdraws only its own email address’s consent to email.');
      }
      const at = atOf(input.at, now);
      const channel = input.kind === 'carrier-block' ? (input.channel ?? 'sms') : (input.channel ?? null);
      const contact = input.contactId === undefined ? null : await contactFor(context, db, place, input.contactId, input.destination !== undefined);
      const destination = input.destination ?? (contact ? primaryFor(contact, channel) : null);
      if (!destination) throw invalid('destination', 'The Contact has no phone number or email for this; name the destination.');
      if (contact && input.destination) checkDestination(contact, input.destination, channel);
      const kind = input.kind === 'opt-out' ? 'withdrawal' : input.kind;
      const span = await informationalSpan(db, place);
      const added = await addWithdrawal(context, db, place, {
        kind,
        destination,
        contactId: input.contactId ?? null,
        channel,
        purpose: kind === 'withdrawal' && input.everyPurpose !== true ? (input.purpose ?? (input.method === IMPORTED ? null : 'marketing')) : null,
        method: input.method,
        words: input.words ?? null,
        note: input.note ?? null,
        at,
        timeZone: timeZoneOf(contact, input.timeZone),
      });
      if (input.contactId !== undefined && (kind === 'carrier-block' || (OPTED_OUT.has(input.method) && input.purpose === undefined && input.everyPurpose !== true))) {
        const groups = channel === null ? [...DND_GROUPS] : [channelOf(channel).dnd];
        const on = await context.tools.call(DND_BY_PERSON, { id: input.contactId, channels: groups, on: true });
        if (!on.ok) throw new ToolError(on.error);
      }
      if (added.standing) return { entry: await entryAsSeen(context, db, place, entryOut(added.standing)), states: [] };
      const { entry, hash, business } = added;
      const kept: NewEntry[] = [entry];
      if (input.destination === undefined && contact && kind !== 'carrier-block') {
        for (const other of destinationsOf(contact, channel)) {
          const otherHash = hashOf(deps.hashKey, other);
          if (otherHash === hash) continue;
          const copy = { ...entry, id: uuidv7(), destination: other, hash: otherHash, copyOf: entry.id };
          await appendEntry(db, copy);
          kept.push(copy);
        }
      }
      context.activity.event({
        type: 'consent.withdrawn',
        schemaVersion: 1,
        ...(entry.contactId ? { recordKind: 'contact', recordId: entry.contactId } : {}),
        data: { entryId: entry.id, kind, channel, purpose: entry.purpose, sendingBusinessId: business.id, method: input.method, entries: kept.map(journaled) },
      });
      const entries = await entriesFor(db, place.accountId, business.id, { hashes: [hash], contactId: entry.contactId });
      const states = statesOf(entries, business.id, { at: deps.now() + 1000, informationalSpan: span }).filter(
        (s) => s.status === 'withdrawn' && kind === 'withdrawal' && withdrawalCovers({ channel, purpose: entry.purpose, source: entry.source }, { channel: s.channel, purpose: s.purpose, informationalSpan: span }),
      );
      return { entry: await entryAsSeen(context, db, place, entryOut(await readBack(db, place.accountId, entry.id))), states: (await asSeen(context, db, place, [], states)).states };
    },
  });

  const dispatchBlock = defineTool({
    name: 'consent.dispatch.block',
    title: "Record the carrier's block a text met as it left",
    description:
      "For the dispatcher only: the carrier confirmed it refused a text because the number replied STOP to this sender. The block is kept in the ledger as consent.withdraw keeps one (kind carrier-block), so every later text to the number is stopped until the person texts START. A block that stands is kept once.",
    input: z.object({ destination: jsonParam(z.object({ phone: z.string().trim().min(1) })), contactId: Id.optional(), note: z.string().optional() }),
    output: z.object({ entry: LedgerEntry }),
    scope: 'sub-account',
    tables: ['consent_entries', 'sending_businesses'],
    actionClass: 'irreversible',
    undo: { none: 'Only the person’s own act lifts a withdrawal: START for a carrier’s block.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    principals: ['system'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    examples: [{ destination: { phone: '+14155550100' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const destination: DestinationValue = { phone: input.destination.phone };
      checkDestinationKind(destination, 'sms');
      const added = await addWithdrawal(context, db, place, {
        kind: 'carrier-block',
        destination,
        contactId: input.contactId ?? null,
        channel: 'sms',
        purpose: null,
        method: 'carrier',
        words: null,
        note: input.note ?? 'The carrier refused a text with error 21610: the person replied STOP and must text START to get texts again.',
        at: new Date(deps.now()).toISOString(),
        timeZone: 'UTC',
      });
      if (added.standing) return { entry: await entryAsSeen(context, db, place, entryOut(added.standing)) };
      const { entry, business } = added;
      context.activity.event({
        type: 'consent.withdrawn',
        schemaVersion: 1,
        ...(entry.contactId ? { recordKind: 'contact', recordId: entry.contactId } : {}),
        data: { entryId: entry.id, kind: entry.kind, channel: entry.channel, purpose: null, sendingBusinessId: business.id, method: 'carrier', entries: [journaled(entry)] },
      });
      return { entry: await entryAsSeen(context, db, place, entryOut(await readBack(db, place.accountId, entry.id))) };
    },
  });

  const list = defineTool({
    name: 'consent.list',
    title: 'Read the consent ledger',
    description:
      'A Contact’s or a destination’s consent history, oldest first: every consent, withdrawal and carrier block, with the current state per destination, Channel and Purpose. A destination’s history stays after its Contact is erased, down to the legal minimum.',
    input: PageInput.extend({ contactId: Id.optional(), destination: jsonParam(Destination).optional() }),
    output: z.object({ entries: z.array(LedgerEntry), cursor: z.string().nullable(), states: z.array(ConsentState) }),
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'view' },
    principals: READERS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    includes: ['activity-log.list'],
    examples: [{ contactId: EXAMPLE_ID }, { destination: { phone: '+14155550100' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      if (input.contactId === undefined && input.destination === undefined) throw invalid('contactId', 'Name the Contact or the destination whose ledger to read.');
      const business = await businessOf(db, place.accountId, place.subAccountId);
      let found: EntryRow[];
      if (input.contactId !== undefined) {
        await requireContact(context, db, place, input.contactId);
        const person = await contactOf(context, input.contactId).catch((error: unknown) => {
          if (error instanceof ToolError && error.body.code === 'not_found') return null;
          throw error;
        });
        const reach = { businessId: business.id, hashes: personMatch(deps.hashKey, person, null).hashes };
        found = await contactEntries(db, place.accountId, input.contactId, input.destination ? hashOf(deps.hashKey, input.destination) : null, reach);
      } else {
        const hash = hashOf(deps.hashKey, input.destination as DestinationValue);
        found = await entriesFor(db, place.accountId, business.id, { hashes: [hash], contactId: null });
      }
      const erased = new Set<string>();
      for (const id of new Set(found.filter((e) => !e.erased && e.contact_id !== null && e.recorded_in === place.subAccountId).map((e) => e.contact_id as string))) {
        if (await wasErased(context, id)) erased.add(id);
      }
      const shown = found.map((e) => (e.contact_id !== null && erased.has(e.contact_id) ? { ...e, erased: true } : e));
      const offset = Number(input.cursor ?? 0) || 0;
      const limit = input.limit ?? 50;
      const span = await informationalSpan(db, place);
      const states = statesOf(
        shown.filter((e) => e.sending_business_id === business.id),
        business.id,
        { at: deps.now(), informationalSpan: span },
      );
      const all = input.contactId !== undefined && input.destination === undefined ? withDnd(shown.map((e) => entryOut(e)), await dndChanges(context, business.id, input.contactId)) : shown.map((e) => entryOut(e));
      const seen = await asSeen(context, db, place, all, states);
      return {
        entries: seen.entries.slice(offset, offset + limit),
        cursor: offset + limit < all.length ? String(offset + limit) : null,
        states: seen.states,
      };
    },
  });

  const exportEvidence = defineTool({
    name: 'consent.evidence.export',
    title: 'Export consent evidence',
    description:
      'Writes a JSON file among the Contact’s files with every consent and withdrawal on file for it, each with its wording, source, time and evidence, and the Sending business it is kept for. Read it through records.files.link. It is a disclosure and cannot be undone.',
    input: z.object({ contactId: Id }),
    output: z.object({ fileId: Id, entries: z.number().int().nonnegative() }),
    scope: 'sub-account',
    tables: ['record_files'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure; delete the file to remove it.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'export' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      const contact = await contactOf(context, input.contactId);
      const business: Business = await businessOf(db, place.accountId, place.subAccountId);
      const found = await contactEntries(db, place.accountId, contact.id, null, { businessId: business.id, hashes: personMatch(deps.hashKey, contact, null).hashes });
      const file = { contactId: contact.id, sendingBusiness: { id: business.id, name: business.name }, entries: (await asSeen(context, db, place, found.map((e) => entryOut(e)))).entries };
      const saved = await addRecordFile(db, place, deps.files, {
        recordId: contact.id,
        name: `consent-evidence-${new Date(deps.now()).toISOString().slice(0, 10)}.json`,
        contentType: 'application/json',
        content: Buffer.from(JSON.stringify(file, null, 2)),
        createdBy: principalOf(context),
      });
      context.activity.change({
        recordKind: 'consent-evidence-export',
        recordId: saved.id,
        before: null,
        after: json({ contactId: contact.id, entries: found.length }),
        versionBefore: null,
        versionAfter: saved.version,
      });
      return { fileId: saved.id, entries: found.length };
    },
  });

  const confirm = defineTool({
    name: 'consent.confirm',
    title: 'Confirm a double opt-in',
    description:
      "Records the person's answer to a double opt-in request: the waiting consent for that destination, Channel and Sending business counts from then, with the reply and its time as evidence. Called by a Channel's inbound reply handler only; Users and agents cannot confirm for the person.",
    input: z.object({
      contactId: Id.optional(),
      destination: Destination.optional(),
      channel: ChannelKind,
      reply: z.string().trim().min(1),
      at: Instant.optional(),
    }),
    output: LedgerEntry,
    scope: 'sub-account',
    tables: ['consent_confirmations'],
    actionClass: 'compensatable',
    undo: { none: 'The ledger is append-only: record a withdrawal with consent.withdraw instead.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'edit' },
    principals: CHANNEL_HANDLERS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    examples: [{ destination: { phone: '+14155550100' }, channel: 'sms', reply: 'YES' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      if (input.contactId === undefined && input.destination === undefined) throw invalid('contactId', 'Name the Contact or the destination that answered.');
      const at = atOf(input.at, deps.now());
      const contact = input.contactId === undefined ? null : await contactFor(context, db, place, input.contactId, input.destination !== undefined);
      const destination = input.destination ?? (contact ? primaryFor(contact, input.channel) : null);
      if (!destination) throw invalid('destination', 'The Contact has no destination on that Channel; name it.');
      if (contact && input.destination) checkDestination(contact, input.destination, input.channel);
      const hash = hashOf(deps.hashKey, destination);
      const business = await businessOf(db, place.accountId, place.subAccountId);
      const entries = business.stored ? await entriesFor(db, place.accountId, business.id, { hashes: [hash], contactId: null }, at) : [];
      const waiting = entries.filter((e) => e.kind === 'consent' && e.awaiting_confirmation && e.destination_hash === hash && e.channel !== null && sameChannel(e.channel, input.channel)).at(-1);
      if (!waiting) throw invalid('reply', 'No consent waits for an answer on that destination and Channel.');
      await confirmEntry(context, place.accountId, waiting, input.channel, input.reply, at);
      return entryAsSeen(context, db, place, entryOut(await readBack(db, place.accountId, waiting.id)));
    },
  });

  const replies = defineTool({
    name: 'consent.replies.read',
    title: 'Read what a reply means for consent',
    description:
      "What a person's reply means for consent, as Consent reads every reply: an opt-out (stop, stopall, quit, end, revoke, opt out, cancel or unsubscribe, in any casing, with punctuation, emoji, spaces or wide letters, or the usual opt-out word of a language of the countries we text abroad, such as STOPP, ARRÊT or BAJA, each alone or with only filler words around it, such as 'stop please', 'please stop', 'stop texting me', 'unsubscribe me' or 'no more texts', an email's above the original it quotes, or as its first line whatever sign-off follows; a reply that says more, such as 'Cancel my 3pm' or 'stop by at 3', opts out of nothing and says so for staff) and the Purposes it withdraws, one consent.withdraw each (STOPALL also one with everyPurpose, for every Purpose none is on file for); for an opt-out texted from a phone number, that it also stops every text to the number until START, as the carrier does (one consent.withdraw with kind carrier-block); or a START, YES or UNSTOP; and whether the carrier's block after STOP stands on the number, so START is recorded with consent.record only then. A Channel's reply handler calls it for every inbound message. Nothing is written.",
    input: z.object({
      contactId: Id.optional(),
      destination: jsonParam(Destination).optional(),
      channel: ChannelKind,
      reply: z.string().min(1).max(2000),
      carrier: z.enum(['opt-out', 'opt-in']).optional(),
    }),
    output: z.object({
      meaning: z.enum(['opt-out', 'opt-in', 'none']),
      withdraws: z.array(Purpose),
      everyPurpose: z.boolean(),
      carrierBlocked: z.boolean(),
      blocksTexts: z.boolean(),
      startsWithOptOut: z.boolean(),
    }),
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'contacts', action: 'view' },
    principals: [...new Set<PrincipalKind>([...READERS, ...CHANNEL_HANDLERS])],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: RECORD_DATA,
    examples: [
      { destination: { phone: '+14155550100' }, channel: 'sms', reply: 'Stop.' },
      { contactId: EXAMPLE_ID, channel: 'sms', reply: 'START' },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      if (input.contactId === undefined && input.destination === undefined) throw invalid('contactId', 'Name the Contact or the destination the reply came from.');
      const contact = input.contactId === undefined ? null : await contactFor(context, db, place, input.contactId, input.destination !== undefined);
      const destination = input.destination ?? (contact ? primaryFor(contact, input.channel) : null);
      if (contact && input.destination) checkDestination(contact, input.destination, input.channel);
      const email = sameChannel(input.channel, 'email');
      const said = email ? ownWords(input.reply) : input.reply;
      const read = email ? emailMeaning(said) : replyMeaning(said);
      const meaning: ReplyMeaning = input.carrier === 'opt-out' ? (read.kind === 'opt-out' ? read : { kind: 'opt-out', everything: false }) : input.carrier === 'opt-in' ? { kind: 'opt-in' } : read;
      const business = await businessOf(db, place.accountId, place.subAccountId);
      const entries = business.stored ? await entriesFor(db, place.accountId, business.id, personMatch(deps.hashKey, contact, destination, input.contactId ?? null)) : [];
      const withdraws: string[] = [];
      if (meaning.kind === 'opt-out') {
        withdraws.push('marketing');
        if (meaning.everything) {
          for (const e of entries) if (e.purpose?.startsWith('informational:') && !withdraws.includes(e.purpose)) withdraws.push(e.purpose);
        }
      }
      const phone = destination !== null && 'phone' in destination;
      const blocked = phone && sameChannel(input.channel, 'sms') && carrierBlock(entries, hashOf(deps.hashKey, destination)) !== null;
      const blocksTexts = meaning.kind === 'opt-out' && phone && sameChannel(input.channel, 'sms');
      return { meaning: meaning.kind, withdraws, everyPurpose: meaning.kind === 'opt-out' && meaning.everything, carrierBlocked: blocked, blocksTexts, startsWithOptOut: meaning.kind === 'none' && startsWithOptOut(said) };
    },
  });

  return [record, withdraw, dispatchBlock, confirm, list, exportEvidence, replies];
}

const DND_CHANNEL: Readonly<Record<string, string>> = { sms: 'sms', email: 'email', calls: 'call', whatsapp: 'whatsapp' };

async function dndChanges(context: ToolContext, sendingBusinessId: string, contactId: string): Promise<LedgerEntry[]> {
  type Line = { recordKind: string; recordId: string; before: unknown; after: unknown };
  type Logged = { id: string; at: string; action: string; principal: { kind: string; id: string }; lines: Line[] };
  const logged: Logged[] = [];
  let cursor: string | null = null;
  do {
    const page = await context.tools.call('activity-log.list', { recordId: contactId, limit: 200, ...(cursor === null ? {} : { cursor }) });
    if (!page.ok) return [];
    const data = page.data as { entries: Logged[]; cursor: string | null };
    for (const item of data.entries) logged.push(item);
    cursor = data.cursor;
  } while (cursor !== null);
  const dndOf = (state: unknown): string[] => {
    const dnd = state !== null && typeof state === 'object' ? (state as { dnd?: unknown }).dnd : undefined;
    return Array.isArray(dnd) ? dnd.filter((g): g is string => typeof g === 'string') : [];
  };
  const out: LedgerEntry[] = [];
  for (const entry of logged.reverse()) {
    if (entry.action !== 'contacts.dnd.set' && entry.action !== 'activity-log.undo') continue;
    const line = entry.lines.find((l) => l.recordKind === 'contact' && l.recordId === contactId);
    if (!line) continue;
    const was = dndOf(line.before);
    const now = dndOf(line.after);
    const on = now.filter((g) => !was.includes(g));
    const off = was.filter((g) => !now.includes(g));
    if (on.length === 0 && off.length === 0) continue;
    const groups = on.length > 0 ? on : off;
    const note = [on.length > 0 ? `Do Not Disturb turned on for ${on.join(', ')}.` : '', off.length > 0 ? `Do Not Disturb turned off for ${off.join(', ')}; that lifts no opt-out.` : ''].filter(Boolean).join(' ');
    out.push({
      id: entry.id,
      kind: 'dnd',
      dnd: on.length > 0 ? 'on' : 'off',
      sendingBusinessId,
      contactId,
      destination: null,
      destinationHash: `dnd:${contactId}`,
      channel: groups.length === 1 ? ((DND_CHANNEL[groups[0] ?? ''] as LedgerEntry['channel'] | undefined) ?? null) : null,
      purpose: null,
      written: false,
      awaitingConfirmation: false,
      source: 'dnd',
      wording: null,
      wordingVersion: null,
      words: null,
      evidence: NO_EVIDENCE,
      note,
      at: { at: entry.at, timeZone: 'UTC' },
      recordedAt: entry.at,
      recordedBy: { kind: entry.principal.kind, id: entry.principal.id },
      erased: false,
    });
  }
  return out;
}

function withDnd(entries: readonly LedgerEntry[], dnd: readonly LedgerEntry[]): LedgerEntry[] {
  const out = [...entries];
  for (const d of dnd) {
    const at = out.findIndex((e) => e.at.at > d.at.at);
    out.splice(at === -1 ? out.length : at, 0, d);
  }
  return out;
}

const DND_BY_PERSON = 'contacts.dnd.by-person';

const OPTED_OUT: ReadonlySet<string | undefined> = new Set(['keyword', 'unsubscribe-link', 'import']);
const IMPORTED = 'import';

const DND_GROUPS = ['sms', 'email', 'calls', 'whatsapp', 'social'] as const;
