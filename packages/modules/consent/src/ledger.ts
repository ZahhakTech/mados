// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { normaliseEmail, type HiddenAddresses } from '@mados/shared';
import { json } from '@mados/record-core';
import { uuidv7, type PrincipalKind, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import { channelOf, channelsReaching, sameChannel } from './channels.ts';
import { destinationsOf, type ContactInfo } from './contacts.ts';
import type { ConsentState, Destination, Evidence, LedgerEntry } from './schemas.ts';
import { dbOf, principalOf, rows } from './scope.ts';

export const ENTRY_KIND = 'consent-entry';

const WRITTEN_SOURCES = new Set(['web-form', 'signed-form']);

export const CHANNEL_HANDLERS: readonly PrincipalKind[] = ['provider', 'app'];

export function isWritten(source: string, confirmed: boolean): boolean {
  return WRITTEN_SOURCES.has(source) || (source === 'keyword' && confirmed);
}

export function isOwnAct(e: { source: string; recordedByKind: string; confirmed: boolean }): boolean {
  if (WRITTEN_SOURCES.has(e.source)) return true;
  return e.source === 'keyword' && ((CHANNEL_HANDLERS as readonly string[]).includes(e.recordedByKind) || e.confirmed);
}

function ownAct(e: EntryRow): boolean {
  return isOwnAct({ source: e.source, recordedByKind: e.recorded_by_kind, confirmed: e.source === 'keyword' && e.written });
}

export interface EntryRow {
  id: string;
  sending_business_id: string;
  recorded_in: string | null;
  contact_id: string | null;
  kind: LedgerEntry['kind'];
  destination: Destination | null;
  destination_hash: string;
  channel: string | null;
  purpose: string | null;
  written: boolean;
  awaiting_confirmation: boolean;
  source: string;
  wording: string | null;
  wording_version: string | null;
  words: string | null;
  evidence: Partial<Evidence>;
  note: string | null;
  at: Date;
  time_zone: string;
  recorded_at: Date;
  recorded_by_kind: string;
  recorded_by_id: string;
  copy_of: string | null;
  erased: boolean;
}

export const ENTRY_COLUMNS = `e.id, e.sending_business_id, e.recorded_in, e.contact_id, e.kind, e.destination, e.destination_hash, e.channel, e.purpose,
  (e.written OR (c.entry_id IS NOT NULL AND e.source IN ('web-form', 'signed-form', 'keyword'))) AS written,
  (e.awaiting_confirmation AND c.entry_id IS NULL) AS awaiting_confirmation,
  e.source, e.wording, e.wording_version, e.words,
  CASE WHEN c.entry_id IS NULL THEN e.evidence
       ELSE jsonb_set(e.evidence, '{confirmation}', coalesce(nullif(e.evidence->'confirmation', 'null'::jsonb), '{}'::jsonb)
         || jsonb_build_object('confirmedAt', to_char(c.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'reply', c.reply)) END AS evidence,
  e.note, e.at, e.time_zone, e.recorded_at, e.recorded_by_kind, e.recorded_by_id, e.copy_of, e.erased`;

export const ENTRY_FROM = 'consent_entries e LEFT JOIN consent_confirmations c ON c.account_id = e.account_id AND c.entry_id = e.id';

export function hashOf(key: string, destination: Destination): string {
  const text =
    'phone' in destination
      ? `phone:${destination.phone}`
      : 'email' in destination
        ? `email:${normaliseEmail(destination.email) ?? destination.email}`
        : `handle:${channelOf(destination.handle.channel).same}:${destination.handle.value}`;
  return createHmac('sha256', key).update(text).digest('hex');
}

export async function rehashMarked(migrator: Pool, key: string): Promise<void> {
  for (;;) {
    const found = await migrator.query<{ account_id: string; id: string; destination: Destination | null }>('SELECT account_id, id, destination FROM consent_entries WHERE rehash LIMIT 500');
    if (found.rows.length === 0) return;
    for (const row of found.rows) {
      if (row.destination === null || !('email' in row.destination)) {
        await migrator.query('UPDATE consent_entries SET rehash = false WHERE account_id = $1 AND id = $2 AND destination IS NOT DISTINCT FROM $3::jsonb', [row.account_id, row.id, row.destination === null ? null : JSON.stringify(row.destination)]);
        continue;
      }
      const destination = { ...row.destination, email: normaliseEmail(row.destination.email) ?? row.destination.email };
      await migrator.query('UPDATE consent_entries SET rehash = false, destination = $4::jsonb, destination_hash = $5 WHERE account_id = $1 AND id = $2 AND destination = $3::jsonb', [
        row.account_id,
        row.id,
        JSON.stringify(row.destination),
        JSON.stringify(destination),
        hashOf(key, destination),
      ]);
    }
  }
}

export function personMatch(key: string, contact: ContactInfo | null, destination: Destination | null, contactId: string | null = contact?.id ?? null): { hashes: string[]; contactId: string | null } {
  const hashes = new Set<string>();
  if (destination) hashes.add(hashOf(key, destination));
  if (contact) for (const d of destinationsOf(contact, null)) hashes.add(hashOf(key, d));
  return { hashes: [...hashes], contactId };
}

export const NO_EVIDENCE: Evidence = { pageUrl: null, ipAddress: null, userAgent: null, reply: null, recordingFileId: null, confirmation: null };

export function entryOut(row: EntryRow, erased = row.erased): LedgerEntry {
  const evidence: Evidence = { ...NO_EVIDENCE, ...row.evidence };
  return {
    id: row.id,
    kind: row.kind,
    sendingBusinessId: row.sending_business_id,
    contactId: erased ? null : row.contact_id,
    destination: erased ? null : row.destination,
    destinationHash: row.destination_hash,
    channel: row.channel,
    purpose: row.purpose,
    written: row.written,
    awaitingConfirmation: row.awaiting_confirmation,
    source: row.source,
    wording: row.wording,
    wordingVersion: row.wording_version,
    words: erased ? null : row.words,
    evidence: erased ? bareEvidence(evidence) : evidence,
    note: erased ? null : row.note,
    at: { at: row.at.toISOString(), timeZone: row.time_zone },
    recordedAt: row.recorded_at.toISOString(),
    recordedBy: { kind: row.recorded_by_kind, id: row.recorded_by_id },
    erased,
  };
}

function bareEvidence(evidence: Evidence): Evidence {
  return { ...NO_EVIDENCE, confirmation: evidence.confirmation ? { ...evidence.confirmation, reply: null } : null };
}

export interface LedgerSight {
  hidden: HiddenAddresses;
  seen: ReadonlySet<string>;
}

const hiddenTo = (destination: Destination | null, hidden: HiddenAddresses): boolean =>
  destination !== null && (('phone' in destination && hidden.phone) || ('email' in destination && hidden.email));

export function entrySeen(entry: LedgerEntry, sight: LedgerSight): LedgerEntry {
  const contactId = entry.contactId !== null && sight.seen.has(entry.contactId) ? entry.contactId : null;
  if (!hiddenTo(entry.destination, sight.hidden)) return { ...entry, contactId };
  return { ...entry, contactId, destination: null, evidence: bareEvidence(entry.evidence) };
}

export function stateSeen(state: ConsentState, sight: LedgerSight): ConsentState {
  const contactId = state.contactId !== null && sight.seen.has(state.contactId) ? state.contactId : null;
  return { ...state, contactId, destination: hiddenTo(state.destination, sight.hidden) ? null : state.destination };
}

export interface NewEntry {
  id: string;
  accountId: string;
  sendingBusinessId: string;
  recordedIn: string | null;
  contactId: string | null;
  kind: LedgerEntry['kind'];
  destination: Destination;
  hash: string;
  channel: string | null;
  purpose: string | null;
  written: boolean;
  awaitingConfirmation: boolean;
  source: string;
  wording: string | null;
  wordingVersion: string | null;
  words: string | null;
  evidence: Partial<Evidence>;
  note: string | null;
  at: string;
  timeZone: string;
  recordedBy: { kind: string; id: string };
  copyOf: string | null;
}

export async function appendEntry(db: ClientBase, e: NewEntry): Promise<void> {
  await db.query(
    `INSERT INTO consent_entries (account_id, id, sending_business_id, recorded_in, contact_id, kind, destination, destination_hash, channel, purpose,
       written, awaiting_confirmation, source, wording, wording_version, words, evidence, note, at, time_zone, recorded_by_kind, recorded_by_id, copy_of)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)`,
    [
      e.accountId,
      e.id,
      e.sendingBusinessId,
      e.recordedIn,
      e.contactId,
      e.kind,
      JSON.stringify(e.destination),
      e.hash,
      e.channel,
      e.purpose,
      e.written,
      e.awaitingConfirmation,
      e.source,
      e.wording,
      e.wordingVersion,
      e.words,
      JSON.stringify(e.evidence),
      e.note,
      e.at,
      e.timeZone,
      e.recordedBy.kind,
      e.recordedBy.id,
      e.copyOf,
    ],
  );
}

export async function loadEntry(db: ClientBase, accountId: string, id: string): Promise<EntryRow | undefined> {
  return (await rows<EntryRow>(db, `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE e.account_id = $1 AND e.id = $2`, [accountId, id]))[0];
}

const SUPPRESSION = ['withdrawal', 'carrier-block', 'carrier-unblock'];

export async function entriesToCarry(db: ClientBase, accountId: string, subAccountId: string, fromId: string, toId: string): Promise<EntryRow[]> {
  return rows<EntryRow>(
    db,
    `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
     WHERE e.account_id = $1 AND e.sending_business_id = $2 AND (e.recorded_in = $3 OR e.kind = ANY ($5::text[]))
       AND NOT EXISTS (SELECT 1 FROM consent_entries t WHERE t.account_id = e.account_id AND t.sending_business_id = $4
                         AND (t.id = coalesce(e.copy_of, e.id) OR t.copy_of = coalesce(e.copy_of, e.id)))
     ORDER BY e.at, e.recorded_at, e.id`,
    [accountId, fromId, subAccountId, toId, SUPPRESSION],
  );
}

export async function appendCopies(db: ClientBase, accountId: string, businessId: string, entries: readonly EntryRow[]): Promise<void> {
  for (let start = 0; start < entries.length; start += 500) {
    const batch = entries.slice(start, start + 500).map((e) => ({ ...e, id: uuidv7(), copy_of: e.copy_of ?? e.id }));
    await db.query(
      `INSERT INTO consent_entries (account_id, id, sending_business_id, recorded_in, contact_id, kind, destination, destination_hash, channel, purpose,
         written, awaiting_confirmation, source, wording, wording_version, words, evidence, note, at, time_zone,
         recorded_at, recorded_by_kind, recorded_by_id, copy_of, erased)
       SELECT $1, r.id, $2, r.recorded_in, r.contact_id, r.kind, r.destination, r.destination_hash, r.channel, r.purpose,
         r.written, r.awaiting_confirmation, r.source, r.wording, r.wording_version, r.words, r.evidence, r.note, r.at, r.time_zone,
         r.recorded_at, r.recorded_by_kind, r.recorded_by_id, r.copy_of, r.erased
       FROM jsonb_to_recordset($3::jsonb) AS r(id uuid, recorded_in uuid, contact_id uuid, kind text, destination jsonb, destination_hash text, channel text, purpose text,
         written boolean, awaiting_confirmation boolean, source text, wording text, wording_version text, words text,
         evidence jsonb, note text, at timestamptz, time_zone text, recorded_at timestamptz, recorded_by_kind text, recorded_by_id text, copy_of uuid, erased boolean)`,
      [accountId, businessId, JSON.stringify(batch)],
    );
  }
}

export async function entriesFor(
  db: ClientBase,
  accountId: string,
  businessId: string,
  match: { hashes: readonly string[]; contactId: string | null },
  until?: string,
): Promise<EntryRow[]> {
  return rows<EntryRow>(
    db,
    `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
     WHERE e.account_id = $1 AND e.sending_business_id = $2 AND (e.destination_hash = ANY ($3::text[]) OR ($4::uuid IS NOT NULL AND e.contact_id = $4))
       AND ($5::timestamptz IS NULL OR e.at <= $5)
     ORDER BY e.at, e.recorded_at, e.id`,
    [accountId, businessId, [...match.hashes], match.contactId, until ?? null],
  );
}

export async function contactEntries(
  db: ClientBase,
  accountId: string,
  contactId: string,
  hash: string | null = null,
  reach: { businessId: string; hashes: readonly string[] } | null = null,
): Promise<EntryRow[]> {
  const found = await rows<EntryRow>(
    db,
    `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM} WHERE e.account_id = $1
       AND (e.contact_id = $2 OR (e.sending_business_id = $4 AND e.destination_hash = ANY ($5::text[])))
       AND ($3::text IS NULL OR e.destination_hash = $3) ORDER BY e.at, e.recorded_at, e.id`,
    [accountId, contactId, hash, reach?.businessId ?? null, [...(reach?.hashes ?? [])]],
  );
  const originals = new Set(found.filter((e) => e.copy_of === null).map((e) => e.id));
  const seen = new Set<string>();
  return found.filter((e) => {
    const root = e.copy_of ?? e.id;
    if ((e.copy_of !== null && originals.has(root)) || seen.has(root)) return false;
    seen.add(root);
    return true;
  });
}

export interface Asked {
  channel: string;
  purpose: string;
  informationalSpan: boolean;
}

export function withdrawalCovers(w: Pick<EntryRow, 'channel' | 'purpose' | 'source'>, asked: Asked): boolean {
  if (w.purpose === null) return w.channel === null || sameChannel(w.channel, asked.channel) || (w.source !== 'import' && asked.purpose !== 'marketing' && asked.informationalSpan);
  const purpose = w.purpose;
  if (purpose !== asked.purpose) return false;
  if (w.channel === null || sameChannel(w.channel, asked.channel)) return true;
  return purpose !== 'marketing' && asked.informationalSpan;
}

export function consentCovers(e: Pick<EntryRow, 'kind' | 'channel' | 'purpose' | 'awaiting_confirmation'>, asked: { channel: string; purpose: string }): boolean {
  if (e.kind !== 'consent' || e.awaiting_confirmation) return false;
  return e.channel !== null && sameChannel(e.channel, asked.channel) && e.purpose === asked.purpose;
}

export function standingWithdrawal(entries: readonly EntryRow[], asked: Asked): EntryRow | null {
  let latest: EntryRow | null = null;
  for (const e of entries) if (e.kind === 'withdrawal' && withdrawalCovers(e, asked)) latest = e;
  if (!latest) return null;
  const since = latest.at.getTime();
  const renewed = entries.some((e) => e.at.getTime() > since && ownAct(e) && consentCovers(e, asked));
  return renewed ? null : latest;
}

export function carrierBlock(entries: readonly EntryRow[], hash: string): EntryRow | null {
  let state: EntryRow | null = null;
  for (const e of entries) {
    if (e.destination_hash !== hash) continue;
    if (e.kind === 'carrier-block') state = e;
    if (e.kind === 'carrier-unblock') state = null;
  }
  return state;
}

export function statesOf(entries: readonly EntryRow[], businessId: string, options: { at: number; informationalSpan: boolean }): ConsentState[] {
  const live = entries.filter((e) => e.at.getTime() <= options.at && e.destination !== null && !e.erased);
  const byDestination = new Map<string, EntryRow[]>();
  for (const e of live) byDestination.set(e.destination_hash, [...(byDestination.get(e.destination_hash) ?? []), e]);
  const out: ConsentState[] = [];
  for (const group of byDestination.values()) {
    const destination = group[0]?.destination;
    if (!destination) continue;
    const channels = new Set<string>('handle' in destination ? [channelOf(destination.handle.channel).same] : channelsReaching('phone' in destination ? 'phone' : 'email'));
    const purposes = new Set<string>();
    for (const e of group) {
      if (e.channel && (e.kind === 'consent' || e.kind === 'withdrawal')) channels.add(channelOf(e.channel).same);
      if (e.purpose && (e.kind === 'consent' || e.kind === 'withdrawal')) purposes.add(e.purpose);
      if (e.kind === 'withdrawal' && e.purpose === null) purposes.add('marketing');
    }
    for (const purpose of purposes) {
      for (const channel of channels) {
        const asked = { channel, purpose, informationalSpan: options.informationalSpan };
        let decided: EntryRow | null = null;
        let status: ConsentState['status'] = 'not-given';
        for (const e of group) {
          if (consentCovers(e, asked) && (status !== 'withdrawn' || ownAct(e))) {
            decided = e;
            status = 'granted';
          } else if (e.kind === 'withdrawal' && withdrawalCovers(e, asked)) {
            decided = e;
            status = 'withdrawn';
          }
        }
        if (!decided) continue;
        out.push({
          contactId: decided.contact_id,
          destination,
          channel,
          purpose,
          sendingBusinessId: businessId,
          status,
          since: decided.at.toISOString(),
          source: decided.source,
        });
      }
    }
  }
  return out;
}

export const CONFIRMATION_REQUESTED = 'consent.confirmation.requested';

export const confirmationSubject = (business: string) => `${business}: confirm you want to hear from us`;

export async function confirmEntry(context: ToolContext, accountId: string, waiting: Pick<EntryRow, 'id' | 'contact_id' | 'purpose' | 'sending_business_id'>, channel: string, reply: string, at: string): Promise<void> {
  const by = principalOf(context);
  await dbOf(context).query(
    `INSERT INTO consent_confirmations (account_id, entry_id, sending_business_id, reply, confirmed_at, recorded_by_kind, recorded_by_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [accountId, waiting.id, waiting.sending_business_id, reply, at, by.kind, by.id],
  );
  context.activity.change({
    recordKind: 'consent-confirmation',
    recordId: waiting.id,
    before: null,
    after: json({ entryId: waiting.id, sendingBusinessId: waiting.sending_business_id, channel, confirmedAt: at }),
    versionBefore: null,
    versionAfter: 1,
  });
  context.activity.event({
    type: 'consent.confirmed',
    schemaVersion: 1,
    ...(waiting.contact_id ? { recordKind: 'contact', recordId: waiting.contact_id } : {}),
    data: { entryId: waiting.id, channel, purpose: waiting.purpose, sendingBusinessId: waiting.sending_business_id },
  });
}

export async function entriesForMany(
  db: ClientBase,
  accountId: string,
  businessId: string,
  matches: readonly { hashes: readonly string[]; contactId: string | null }[],
  until?: string,
): Promise<EntryRow[][]> {
  const hashes = [...new Set(matches.flatMap((m) => m.hashes))];
  const contactIds = [...new Set(matches.flatMap((m) => (m.contactId === null ? [] : [m.contactId])))];
  if (hashes.length === 0 && contactIds.length === 0) return matches.map(() => []);
  const all = await rows<EntryRow>(
    db,
    `SELECT ${ENTRY_COLUMNS} FROM ${ENTRY_FROM}
     WHERE e.account_id = $1 AND e.sending_business_id = $2 AND (e.destination_hash = ANY ($3::text[]) OR e.contact_id = ANY ($4::uuid[]))
       AND ($5::timestamptz IS NULL OR e.at <= $5)
     ORDER BY e.at, e.recorded_at, e.id`,
    [accountId, businessId, hashes, contactIds, until ?? null],
  );
  return matches.map((m) => {
    const mine = new Set(m.hashes);
    return all.filter((e) => mine.has(e.destination_hash) || (m.contactId !== null && e.contact_id === m.contactId));
  });
}
