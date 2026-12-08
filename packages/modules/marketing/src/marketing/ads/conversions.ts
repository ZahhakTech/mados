// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, RecordId, dbOf, invalid, kept, one, placeOf, recordTool, rows, unseenIds, type Place } from '@mados/record-core';
import { EventJobInput, fixPage, namesId, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, logChange, type ObjectKind, type Row } from '../../objects.ts';
import { answerOf, threw, type Thrown } from '../../outside.ts';
import type { AdNetwork, ConversionEvent, ConversionReply, Refusal } from '../../providers.ts';
import { MARKETING } from '../common.ts';
import { AD_ACCOUNT, adAccountHere, adAccountRevoked, claimOnAccount, connection, type AdNetworks } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const CONVERSION_SETTINGS: ObjectKind = { kind: 'ad-conversion-settings', table: 'ad_conversion_settings', columns: ['ad_account_id', 'events'], remove: { events: [] } };
export const CONVERSION: ObjectKind = { kind: 'ad-conversion', table: 'ad_conversions', columns: ['status', 'reason', 'attempts', 'sent_at', 'received', 'messages', 'trace'], remove: { status: 'skipped' } };

const EVENT_KINDS = ['form-lead', 'booking', 'opportunity-won', 'payment'] as const;
const EventKind = z.enum(EVENT_KINDS);
export const RETRY_TOOL = 'ad-conversions.retry';
const RETRY_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const CONSENT_COUNTRIES = new Set(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'GB', 'CH']);
const CONTACT_READ = 'contacts.get';
const ADDRESSES = 'contacts.addresses.get';
const ATTRIBUTION = 'attribution.get';
const CONSENT_LIST = 'consent.list';
const OPPORTUNITY_READ = 'opportunities.get';
const BOOKING_READ = 'calendars.bookings.get';
const PAYMENT_READ = 'payments.payments.get';
export const TRACKING_PURPOSE = 'informational:ad-tracking';
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "One Sub-account's own ad account and Contacts." } as const;

const Conversion = z.object({
  id: Id,
  adAccountId: Id,
  eventId: z.string(),
  name: z.string(),
  contactId: Id.nullable(),
  happenedAt: BoundedOffsetInstant,
  valueMicros: z.number().nullable(),
  currency: z.string().nullable(),
  clickId: z.string().nullable(),
  status: z.enum(['sent', 'rejected', 'retrying', 'failed', 'skipped']),
  reason: z.string().nullable(),
  attempts: z.number().int(),
  received: z.number().int().nullable(),
  messages: z.array(z.string()),
  trace: z.string().nullable(),
});

function conversionOut(row: Row): z.input<typeof Conversion> {
  return {
    id: row.id,
    adAccountId: String(row['ad_account_id']),
    eventId: String(row['event_id']),
    name: String(row['name']),
    contactId: typeof row['contact_id'] === 'string' ? row['contact_id'] : null,
    happenedAt: isoOrNull(row['happened_at']) ?? new Date(0).toISOString(),
    valueMicros: row['value_micros'] === null || row['value_micros'] === undefined ? null : Number(row['value_micros']),
    currency: typeof row['currency'] === 'string' ? row['currency'] : null,
    clickId: typeof row['click_id'] === 'string' ? row['click_id'] : null,
    status: (['sent', 'rejected', 'retrying', 'failed', 'skipped'] as const).find((s) => s === row['status']) ?? 'failed',
    reason: typeof row['reason'] === 'string' ? row['reason'] : null,
    attempts: Number(row['attempts'] ?? 0),
    received: typeof row['received'] === 'number' ? row['received'] : null,
    messages: Array.isArray(row['messages']) ? row['messages'].filter((m): m is string => typeof m === 'string') : [],
    trace: typeof row['trace'] === 'string' ? row['trace'] : null,
  };
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

interface Who {
  emailSha256: string | null;
  phoneSha256: string | null;
  country: string | null;
  clickId: string | null;
}

async function whoIs(context: ToolContext, contactId: string, kinds: readonly string[] | undefined): Promise<Who | null> {
  const got = await context.tools.call(ADDRESSES, { id: contactId });
  if (!got.ok) return null;
  const c = got.data as { email?: unknown; phone?: unknown; address?: { country?: unknown } | null; timeZone?: unknown };
  const country = typeof c.address?.country === 'string' ? c.address.country : typeof c.timeZone === 'string' && c.timeZone.startsWith('Europe/') ? 'EU' : null;
  let clickId: string | null = null;
  const touches = await context.tools.call(ATTRIBUTION, { contactId });
  if (touches.ok) {
    type Touch = { clickId?: unknown; clickKind?: unknown };
    const all = (touches.data as { touches?: Touch[]; first?: Touch | null; latest?: Touch | null }) ?? {};
    const list = [...(all.touches ?? []), ...(all.latest ? [all.latest] : []), ...(all.first ? [all.first] : [])];
    const hit = list.find((t) => typeof t.clickId === 'string' && t.clickId !== '' && (kinds === undefined || (typeof t.clickKind === 'string' && kinds.includes(t.clickKind))));
    clickId = hit && typeof hit.clickId === 'string' ? hit.clickId : null;
  }
  return {
    emailSha256: typeof c.email === 'string' && c.email.trim() !== '' ? sha256(c.email.trim().toLowerCase()) : null,
    phoneSha256: typeof c.phone === 'string' && c.phone.replace(/\D/g, '') !== '' ? sha256(c.phone.replace(/\D/g, '')) : null,
    country: country === null ? null : country.toUpperCase().slice(0, 2),
    clickId,
  };
}

function noConsent(country: string | null): string {
  return `The Contact is in ${country === 'EU' ? 'Europe' : `a country (${country ?? ''})`}, where sharing their actions with an ad network needs their consent (${TRACKING_PURPOSE}), and they have not given it.`;
}

async function trackingAllowed(context: ToolContext, contactId: string, country: string | null): Promise<boolean> {
  if (country === null || (country !== 'EU' && !CONSENT_COUNTRIES.has(country))) return true;
  const got = await context.tools.call(CONSENT_LIST, { contactId });
  if (!got.ok) return false;
  const states = (got.data as { states?: { purpose?: unknown; status?: unknown }[] }).states ?? [];
  return states.some((state) => state.purpose === TRACKING_PURPOSE && state.status === 'granted');
}

interface Ask {
  adAccount: Row;
  eventId: string;
  name: string;
  contactId: string | null;
  at: string;
  valueMicros: number | null;
  currency: string | null;
  clickId: string | null;
}

interface Outgoing {
  network: AdNetwork;
  token: string;
  ref: string;
  event: ConversionEvent;
}

type TryAnswer = ConversionReply | (Refusal & { retry?: true }) | Thrown;

type Prepared =
  | { kind: 'existing'; row: Row }
  | { kind: 'skip'; account: Row; values: Record<string, unknown> }
  | { kind: 'try'; account: Row; values: Record<string, unknown>; out: Outgoing | null; trouble: Thrown | null }
  | { kind: 'busy' };

const NOT_SENT: TryAnswer = { ok: false, reason: 'It was not sent.', retry: true };

const claimKey = (eventId: string) => `conversion:${eventId}`;

const sendingNow = () => new ToolError({ code: 'operation_in_progress', message: 'This conversion is being sent to its network now; it shows in ad-conversions.list once the network answers.', retryAfterSeconds: 120 });

function eventOfRow(row: Record<string, unknown>, who: Who | null, now: number): ConversionEvent {
  return {
    eventId: String(row['event_id']),
    name: String(row['name']),
    at: isoOrNull(row['happened_at']) ?? new Date(now).toISOString(),
    valueMicros: row['value_micros'] === null || row['value_micros'] === undefined ? null : Number(row['value_micros']),
    currency: typeof row['currency'] === 'string' ? row['currency'] : null,
    person: { emailSha256: who?.emailSha256 ?? null, phoneSha256: who?.phoneSha256 ?? null },
    clickId: typeof row['click_id'] === 'string' ? row['click_id'] : null,
  };
}

async function reach(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, account: Row, row: Record<string, unknown>, who: Who | null): Promise<{ out: Outgoing | null; trouble: Thrown | null } | 'busy'> {
  let link: { network: AdNetwork; token: string; ref: string };
  try {
    link = await connection(context, db, networks, account);
  } catch (error) {
    return { out: null, trouble: { ok: false, reason: error instanceof Error ? error.message : String(error), thrown: error } };
  }
  if (!(await claimOnAccount(context, db, place, account.id, claimKey(String(row['event_id']))))) return 'busy';
  const dataset = typeof account['dataset_ref'] === 'string' ? { datasetRef: account['dataset_ref'] } : {};
  const lead = typeof row['contact_id'] === 'string' ? await leadOf(db, place, account.id, row['contact_id'], row['happened_at'], row['created_at'] ?? null) : undefined;
  return { out: { ...link, event: { ...eventOfRow(row, who, context.now()), ...dataset, ...(lead === undefined ? {} : { leadRef: lead.external_ref }) } }, trouble: null };
}

function leadOf(db: ClientBase, place: Place, adAccountId: string, contactId: string, happenedAt: unknown, keptAt: unknown): Promise<{ external_ref: string } | undefined> {
  return one<{ external_ref: string }>(
    db,
    `SELECT l.external_ref FROM ad_leads l JOIN ad_lead_forms f ON f.sub_account_id = l.sub_account_id AND f.account_id = l.account_id AND f.id = l.form_id
      WHERE l.sub_account_id = $1 AND l.account_id = $2 AND f.ad_account_id = $3 AND l.contact_id = $4 AND l.status = 'added'
        AND l.answered_at <= $5 AND ($6::timestamptz IS NULL OR l.answered_at <= $6)
      ORDER BY l.answered_at DESC LIMIT 1`,
    [place.subAccountId, place.accountId, adAccountId, contactId, happenedAt, keptAt],
  );
}

async function prepare(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, ask: Ask): Promise<Prepared> {
  const existing = await keptAs(db, place, ask.adAccount.id, ask.eventId);
  if (existing) return { kind: 'existing', row: existing };
  const who = ask.contactId === null ? null : await whoIs(context, ask.contactId, networks.get(String(ask.adAccount['network']))?.clickKinds);
  const base = {
    id: uuidv7(),
    ad_account_id: ask.adAccount.id,
    event_id: ask.eventId,
    name: ask.name,
    contact_id: ask.contactId,
    happened_at: ask.at,
    value_micros: ask.valueMicros,
    currency: ask.currency,
    click_id: ask.clickId ?? who?.clickId ?? null,
  };
  const unread = ask.contactId !== null && who === null;
  if (unread || (ask.contactId !== null && who !== null && !(await trackingAllowed(context, ask.contactId, who.country)))) {
    return { kind: 'skip', account: ask.adAccount, values: { ...base, status: 'skipped', reason: unread ? GONE : noConsent(who?.country ?? null) } };
  }
  const reached = await reach(context, db, place, networks, ask.adAccount, base, who);
  if (reached === 'busy') return { kind: 'busy' };
  const meanwhile = reached.out === null ? undefined : await keptAs(db, place, ask.adAccount.id, ask.eventId);
  if (meanwhile) return { kind: 'existing', row: meanwhile };
  return { kind: 'try', account: ask.adAccount, values: base, ...reached };
}

/** @outside */
async function sendConversions(outgoing: readonly Outgoing[]): Promise<TryAnswer[]> {
  const out: TryAnswer[] = [];
  for (const o of outgoing) out.push(await answerOf(() => o.network.sendConversion(o.token, o.ref, o.event)));
  return out;
}

function revokedBy(context: ToolContext, place: Place, networks: AdNetworks, account: Row, answer: TryAnswer | null): void {
  if (answer !== null && !answer.ok && !threw(answer) && answer.revoked === true) adAccountRevoked(context, place, networks, account, answer.reason);
}

async function recordFirst(context: ToolContext, db: ClientBase, place: Place, networks: AdNetworks, prepared: Extract<Prepared, { kind: 'skip' | 'try' }>, answer: TryAnswer | null): Promise<{ row: Row; fresh: boolean }> {
  if (prepared.kind === 'try') revokedBy(context, place, networks, prepared.account, answer);
  const there = await keptAs(db, place, prepared.account.id, String(prepared.values['event_id']));
  if (there) return { row: there, fresh: false };
  const tried = prepared.kind === 'try' ? afterTry(context, prepared.trouble ?? answer ?? NOT_SENT, 1) : {};
  const row = await insertRow(db, place, CONVERSION, { ...prepared.values, ...tried });
  logChange(context, CONVERSION, null, row);
  if (prepared.kind === 'try') await followUp(context, db, prepared.account, row);
  return { row, fresh: true };
}

function keptAs(db: ClientBase, place: Place, adAccountId: string, eventId: string): Promise<Row | undefined> {
  return one<Row>(db, 'SELECT * FROM ad_conversions WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND event_id = $4', [place.subAccountId, place.accountId, adAccountId, eventId]);
}

function conversionRow(db: ClientBase, place: Place, id: string): Promise<Row | undefined> {
  return one<Row>(db, 'SELECT * FROM ad_conversions WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
}

const GONE = "The Contact's details could not be read (they may have been deleted or erased), so their consent could not be checked.";

function afterTry(context: ToolContext, answer: TryAnswer, attempts: number): Record<string, unknown> {
  if (answer.ok) return { status: 'sent', reason: null, attempts, sent_at: new Date(context.now()).toISOString(), received: answer.received ?? null, messages: answer.messages ?? null, trace: answer.trace ?? null };
  const again = threw(answer) || answer.retry === true || answer.revoked === true;
  if (again && attempts < MAX_ATTEMPTS) return { status: 'retrying', reason: answer.reason, attempts };
  return { status: again ? 'failed' : 'rejected', reason: answer.reason, attempts };
}

async function followUp(context: ToolContext, db: ClientBase, account: Row, after: Row): Promise<void> {
  const attempts = Number(after['attempts'] ?? 0);
  if (after['status'] === 'retrying') await planRetry(context, db, after.id, attempts);
  if (after['status'] === 'failed') {
    context.activity.event({
      type: 'marketing.ad-conversion.failed',
      schemaVersion: 1,
      data: {
        conversionId: after.id,
        attention: {
          key: `ad-conversions-failing:ad-account:${account.id}`,
          kind: 'ad-conversions-failing',
          title: `Conversions are not reaching ${String(account['name'])}`,
          detail: `${typeof after['reason'] === 'string' ? after['reason'] : 'The network did not take it.'} It was tried ${attempts} times.`,
          about: { kind: AD_ACCOUNT.kind, id: account.id },
          fix: { label: 'Check the ad account', tool: null, input: null, url: fixPage(context.tenant.subAccountId, 'settings/ad-accounts') },
          right: { module: MARKETING, action: 'manage-settings' },
        },
      },
    });
  }
}

async function planRetry(context: ToolContext, db: ClientBase, conversionId: string, attempts: number): Promise<void> {
  const now = context.now();
  await scheduleEvent(db, { key: `${RETRY_TOOL}:${conversionId}`, type: 'ad-conversions.retry-due', data: { conversionId }, at: new Date(now + RETRY_MS * Math.max(attempts, 1)), now, tool: RETRY_TOOL });
}

export function conversionTools(networks: AdNetworks): AnyTool[] {
  const configure = recordTool({
    name: 'ad-conversions.configure',
    title: 'Choose which events go to an ad network',
    description: "Chooses which events go to an ad account as conversions: form-lead (a form answered by a Contact), booking, opportunity-won and payment (a payment that succeeded). Each then goes once, with hashed identifiers, the ad click id when known, and its value and currency. Undo puts the earlier choice back.",
    input: z.object({ adAccountId: Id, events: z.array(EventKind).max(EVENT_KINDS.length) }),
    output: z.object({ adAccountId: Id, events: z.array(EventKind) }),
    tables: ['ad_conversion_settings'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, events: ['opportunity-won'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const events = [...new Set(input.events)].sort();
      const before = await one<Row>(db, 'SELECT * FROM ad_conversion_settings WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 FOR UPDATE', [place.subAccountId, place.accountId, account.id]);
      if (!before) {
        const row = await insertRow(db, place, CONVERSION_SETTINGS, { id: uuidv7(), ad_account_id: account.id, events });
        logChange(context, CONVERSION_SETTINGS, null, row);
        return { adAccountId: account.id, events };
      }
      const { changed } = await changeRow(context, db, place, CONVERSION_SETTINGS, before, { events });
      const out = { adAccountId: account.id, events };
      return changed ? out : kept(context, out);
    },
  });

  const send = recordTool({
    name: 'ad-conversions.send',
    title: 'Send a conversion to an ad network',
    description:
      "Sends one conversion for a Contact to an ad account (a workflow step can): its name, value and currency, with hashed email and phone and the ad click id when known, under an event id (one is made from the name and Contact when absent) so it goes once. Where the Contact's country needs consent for tracking, it goes only with it, else it is kept as skipped with why. A rejection is kept with the network's reason and never retried; a timeout is retried with the same event id.",
    input: z.object({
      adAccountId: namesId({ read: 'ad-accounts.get' }),
      contactId: RecordId,
      name: z.string().trim().min(1).max(100),
      valueMicros: z.number().int().min(0).max(1e15).optional(),
      currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      eventId: z.string().trim().min(1).max(200).optional(),
      clickId: z.string().trim().min(1).max(500).optional(),
    }),
    output: Conversion,
    tables: ['ad_conversions', 'ad_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'A conversion that reached the network stays there.' },
    permission: { module: MARKETING, action: 'send' },
    includes: [CONTACT_READ, ADDRESSES, ATTRIBUTION, CONSENT_LIST],
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, contactId: EXAMPLE_ID, name: 'Purchase', valueMicros: 1_000_000_000, currency: 'USD' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const first = dbOf(context);
      const account = await adAccountHere(context, first, place, networks, input.adAccountId);
      const found = await context.tools.call(CONTACT_READ, { id: input.contactId });
      if (!found.ok) throw found.error.code === 'not_found' || found.error.code === 'forbidden' ? new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: 'contactId', message: 'Not found.' }] }) : new ToolError(found.error);
      if ((input.valueMicros === undefined) !== (input.currency === undefined)) throw invalid(input.currency === undefined ? 'currency' : 'valueMicros', 'A value goes with its currency.');
      const nowIso = new Date(context.now()).toISOString();
      const prepared = await prepare(context, first, place, networks, {
        adAccount: account,
        eventId: input.eventId ?? `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${input.contactId}:${nowIso.slice(0, 10)}`,
        name: input.name,
        contactId: input.contactId,
        at: nowIso,
        valueMicros: input.valueMicros ?? null,
        currency: input.currency ?? null,
        clickId: input.clickId ?? null,
      });
      if (prepared.kind === 'existing') return kept(context, conversionOut(prepared.row));
      if (prepared.kind === 'busy') throw sendingNow();
      const out = prepared.kind === 'try' ? prepared.out : null;
      const answers = out === null ? [] : await context.outside(() => sendConversions([out]), { again: 'checks-first' });
      const { row, fresh } = await recordFirst(context, dbOf(context), place, networks, prepared, answers[0] ?? null);
      return fresh ? conversionOut(row) : kept(context, conversionOut(row));
    },
  });

  const list = recordTool({
    name: 'ad-conversions.list',
    title: 'List conversions sent to ad networks',
    description:
      "Conversions sent (or skipped, rejected, retrying) to an ad account, newest first, with why. A sent one carries the network's answer: the events it says it received (null when it does not say) and its messages; one it received none of, or answered with messages, may not count there. Those of Contacts your Role does not show are left out.",
    input: z.object({ adAccountId: Id.optional(), contactId: Id.optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ conversions: z.array(Conversion) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.adAccountId !== undefined) await adAccountHere(context, db, place, networks, input.adAccountId);
      const found = await rows<Row>(
        db,
        `SELECT * FROM ad_conversions WHERE sub_account_id = $1 AND account_id = $2 AND ($3::uuid IS NULL OR ad_account_id = $3) AND ($4::uuid IS NULL OR contact_id = $4) ORDER BY created_at DESC, id DESC LIMIT $5`,
        [place.subAccountId, place.accountId, input.adAccountId ?? null, input.contactId ?? null, input.limit ?? 50],
      );
      const hidden = await unseenIds(context, place, found.map((r) => r['contact_id']).filter((id): id is string => typeof id === 'string'));
      return { conversions: found.filter((r) => typeof r['contact_id'] !== 'string' || !hidden.has(r['contact_id'])).map(conversionOut) };
    },
  });

  const retry = recordTool({
    name: RETRY_TOOL,
    title: 'Send a conversion again',
    description: "For the platform's timers only: a conversion the network timed out on goes again with the same event id.",
    input: DueEvent,
    output: z.object({ conversionId: Id.nullable(), status: z.string() }),
    tables: ['ad_conversions', 'ad_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'A conversion that reached the network stays there.' },
    principals: ['system'],
    platformCalls: [ADDRESSES, ATTRIBUTION, CONSENT_LIST],
    permission: { module: MARKETING, action: 'send' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'ad-conversions.retry-due', recordKind: null, recordId: null, data: { conversionId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await takeDue(db, input.eventId))) return kept(context, { conversionId: null, status: 'none' });
      const id = typeof input.data['conversionId'] === 'string' && Id.safeParse(input.data['conversionId']).success ? input.data['conversionId'] : null;
      if (id === null) return kept(context, { conversionId: null, status: 'none' });
      const row = await conversionRow(db, place, id);
      if (!row || row['status'] !== 'retrying') return kept(context, { conversionId: id, status: typeof row?.['status'] === 'string' ? row['status'] : 'none' });
      const account = await one<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, String(row['ad_account_id'])]);
      if (!account) return kept(context, { conversionId: id, status: 'retrying' });
      const contactId = typeof row['contact_id'] === 'string' ? row['contact_id'] : null;
      const who = contactId === null ? null : await whoIs(context, contactId, networks.get(String(account['network']))?.clickKinds);
      if (contactId !== null && (who === null || !(await trackingAllowed(context, contactId, who.country)))) {
        const { row: after } = await changeRow(context, db, place, CONVERSION, row, { status: 'skipped', reason: who === null ? GONE : noConsent(who.country) });
        return { conversionId: id, status: String(after['status']) };
      }
      const attempts = Number(row['attempts'] ?? 0) + 1;
      const reached = await reach(context, db, place, networks, account, row, who);
      if (reached === 'busy' || reached.trouble === null) await planRetry(context, db, id, attempts);
      if (reached === 'busy') return kept(context, { conversionId: id, status: 'retrying' });
      const out = reached.out;
      const answers = out === null ? [] : await context.outside(() => sendConversions([out]), { again: 'checks-first' });
      revokedBy(context, place, networks, account, answers[0] ?? null);
      const tx = dbOf(context);
      const now = await conversionRow(tx, place, id);
      if (!now || now['status'] !== 'retrying') return kept(context, { conversionId: id, status: typeof now?.['status'] === 'string' ? now['status'] : 'none' });
      const { row: after } = await changeRow(context, tx, place, CONVERSION, now, afterTry(context, reached.trouble ?? answers[0] ?? NOT_SENT, attempts));
      await followUp(context, tx, account, after);
      return { conversionId: id, status: String(after['status']) };
    },
  });

  const capture = recordTool({
    name: 'ad-conversions.capture',
    title: 'Send the chosen events as conversions',
    description: "The platform's own job: a form's new lead, an appointment, an Opportunity won or a payment that succeeded goes as a conversion to each ad account that chose that event, once per event, read from its own module.",
    input: EventJobInput,
    output: z.object({ sent: z.number().int() }),
    tables: ['ad_conversions', 'ad_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'A conversion that reached the network stays there.' },
    principals: ['system'],
    platformCalls: [ADDRESSES, ATTRIBUTION, CONSENT_LIST, OPPORTUNITY_READ, BOOKING_READ, PAYMENT_READ],
    permission: { module: MARKETING, action: 'send' },
    onEvents: ['opportunities.status-changed', 'calendars.booking.created', 'sites.form.submitted', 'payments.payment.succeeded'],
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'opportunities.status-changed', recordKind: 'opportunity', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ev = await eventOf(context, input);
      if (ev === null) return kept(context, { sent: 0 });
      const settings = await rows<Row>(db, 'SELECT s.*, a.status AS account_status FROM ad_conversion_settings s JOIN ad_accounts a ON a.sub_account_id = s.sub_account_id AND a.account_id = s.account_id AND a.id = s.ad_account_id WHERE s.sub_account_id = $1 AND s.account_id = $2 AND $3 = ANY (s.events) ORDER BY s.ad_account_id', [
        place.subAccountId,
        place.accountId,
        ev.kind,
      ]);
      const prepared: Extract<Prepared, { kind: 'skip' | 'try' }>[] = [];
      for (const s of settings) {
        const account = await one<Row>(db, 'SELECT * FROM ad_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, String(s['ad_account_id'])]);
        if (!account || account['status'] === 'disconnected') continue;
        const got = await prepare(context, db, place, networks, { adAccount: account, eventId: ev.eventId, name: ev.name, contactId: ev.contactId, at: ev.at, valueMicros: ev.valueMicros, currency: ev.currency, clickId: null });
        if (got.kind === 'busy') throw sendingNow();
        if (got.kind !== 'existing') prepared.push(got);
      }
      const outgoing = prepared.flatMap((p) => (p.kind === 'try' && p.out !== null ? [p.out] : []));
      const answers = outgoing.length === 0 ? [] : await context.outside(() => sendConversions(outgoing), { again: 'checks-first' });
      const tx = dbOf(context);
      let sent = 0;
      for (const p of prepared) {
        const answer = p.kind === 'try' && p.out !== null ? (answers[outgoing.indexOf(p.out)] ?? null) : null;
        const { fresh } = await recordFirst(context, tx, place, networks, p, answer);
        if (fresh) sent++;
      }
      return sent === 0 ? kept(context, { sent }) : { sent };
    },
  });

  return [configure, send, list, retry, capture];
}

interface Captured {
  kind: (typeof EVENT_KINDS)[number];
  eventId: string;
  name: string;
  contactId: string | null;
  at: string;
  valueMicros: number | null;
  currency: string | null;
}

async function eventOf(context: ToolContext, input: z.infer<typeof EventJobInput>): Promise<Captured | null> {
  const at = new Date(context.now()).toISOString();
  const id = input.recordId;
  if (id === null) return null;
  switch (input.type) {
    case 'opportunities.status-changed': {
      const got = await context.tools.call(OPPORTUNITY_READ, { id });
      if (!got.ok) return null;
      const o = got.data as { status?: unknown; contactId?: unknown; value?: { amountMicros?: unknown; currency?: unknown } | null; closedOn?: unknown };
      if (o.status !== 'won') return null;
      const micros = typeof o.value?.amountMicros === 'number' ? o.value.amountMicros : null;
      const closed = typeof o.closedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.closedOn) ? `${o.closedOn}T12:00:00.000Z` : at;
      return { kind: 'opportunity-won', eventId: `opportunity-won:${id}`, name: 'Purchase', contactId: typeof o.contactId === 'string' ? o.contactId : null, at: closed, valueMicros: micros, currency: micros === null || typeof o.value?.currency !== 'string' ? null : o.value.currency };
    }
    case 'calendars.booking.created': {
      const got = await context.tools.call(BOOKING_READ, { id });
      if (!got.ok) return null;
      const b = got.data as { contactId?: unknown; booking?: { contactId?: unknown } };
      const contactId = typeof b.contactId === 'string' ? b.contactId : typeof b.booking?.contactId === 'string' ? b.booking.contactId : null;
      return { kind: 'booking', eventId: `booking:${id}`, name: 'Schedule', contactId, at, valueMicros: null, currency: null };
    }
    case 'payments.payment.succeeded': {
      if (input.recordKind !== 'payment') return null;
      const got = await context.tools.call(PAYMENT_READ, { id });
      if (!got.ok) return null;
      const p = got.data as { status?: unknown; contactId?: unknown; amount?: { amountMicros?: unknown; currency?: unknown }; paidAt?: unknown };
      if (p.status !== 'succeeded') return null;
      const micros = typeof p.amount?.amountMicros === 'number' ? p.amount.amountMicros : null;
      const paid = typeof p.paidAt === 'string' && !Number.isNaN(Date.parse(p.paidAt)) ? new Date(p.paidAt).toISOString() : at;
      return { kind: 'payment', eventId: `payment:${id}`, name: 'Purchase', contactId: typeof p.contactId === 'string' ? p.contactId : null, at: paid, valueMicros: micros, currency: micros === null || typeof p.amount?.currency !== 'string' ? null : p.amount.currency };
    }
    case 'sites.form.submitted': {
      if (input.recordKind !== 'contact') return null;
      return { kind: 'form-lead', eventId: `form-lead:${input.eventId}`, name: 'Lead', contactId: id, at, valueMicros: null, currency: null };
    }
    default:
      return null;
  }
}
