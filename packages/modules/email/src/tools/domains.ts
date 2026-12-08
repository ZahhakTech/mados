// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, type ConnectionGate } from '@mados/db';
import { derivedId, EXAMPLE_ID, forbidden, Id, invalid, notFound, one, placeOf, type Place, recordTool, rows, dbOf } from '@mados/record-core';
import { DOMAIN_NAME, DOMAIN_NAME_MAX, isDomainName } from '@mados/shared';
import { kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { DueEvent } from '@mados/engine';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { domainFailing, domainRestored } from '../attention.ts';
import { addressAt, callTool, lower, passUp, requireSettings, userOf } from '../common.ts';
import { checkRecords, reasonOf, recordsFor, replyDomainOf } from '../dns.ts';
import { DOMAIN, loadRow, logChange, SENDER, USER_DEFAULT, type Row } from '../objects.ts';
import type { EmailDeps } from '../providers.ts';
import { Domain, type DnsRecord, HeaderText, Sender } from '../schemas.ts';

const SENDING: ConnectionGate = { add: 'public.email_sending_connection_add', change: 'public.email_connection_change' };

export interface DomainRow extends Row {
  domain: string;
  reply_domain: string;
  records: DnsRecord[];
  status: 'pending' | 'verified' | 'failing';
  status_reason: string | null;
  checked_at: Date | null;
  verified_at: Date | null;
  marketing_paused_at: Date | null;
  paused_reason: string | null;
  warm_up_cap?: number | null;
  created_at: Date;
  deleted_at: Date | null;
}

export interface SenderRow extends Row {
  domain_id: string;
  address: string;
  display_name: string;
  reply_to: string | null;
  photo_url: string | null;
  is_default: boolean;
  deleted_at: Date | null;
}

const CAMPAIGNS_USING = 'email-campaigns.usage.find';

export const WARM_UP = [50, 100, 200, 400, 800, 1500, 2500, 4000, 6000, 8000, 10000, 15000, 20000, 30000] as const;
const DAY = 86_400_000;

export const liveDomain = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<DomainRow>(db, `SELECT * FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);

export const domainByName = (db: ClientBase, place: Place, name: string) =>
  one<DomainRow>(db, 'SELECT * FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND domain = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, name]);

export const liveSender = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<SenderRow>(db, `SELECT * FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);

export const senderByAddress = (db: ClientBase, place: Place, address: string) =>
  one<SenderRow>(db, 'SELECT * FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND address = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, address]);

export async function defaultSender(db: ClientBase, place: Place, userId: string | null): Promise<SenderRow | undefined> {
  if (userId !== null) {
    const mine = await one<SenderRow>(
      db,
      `SELECT s.* FROM email_user_defaults d JOIN email_senders s ON s.sub_account_id = d.sub_account_id AND s.account_id = d.account_id AND s.id = d.sender_id AND s.deleted_at IS NULL
       WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.user_id = $3 AND d.deleted_at IS NULL`,
      [place.subAccountId, place.accountId, userId],
    );
    if (mine) return mine;
  }
  return one<SenderRow>(db, 'SELECT * FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND is_default AND deleted_at IS NULL', [place.subAccountId, place.accountId]);
}

async function myDefaultId(db: ClientBase, place: Place, userId: string | null): Promise<string | null> {
  if (userId === null) return null;
  const row = await one<{ sender_id: string | null }>(db, 'SELECT sender_id FROM email_user_defaults WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 AND deleted_at IS NULL', [
    place.subAccountId,
    place.accountId,
    userId,
  ]);
  return row?.sender_id ?? null;
}

export const canSend = (domain: DomainRow | undefined) => domain !== undefined && domain.deleted_at === null && domain.status === 'verified';

export async function verifiedReplyTo(db: ClientBase, place: Place, field: string, raw: string): Promise<string> {
  const address = addressAt(field, raw);
  const name = address.slice(address.lastIndexOf('@') + 1);
  if (!canSend(await domainByName(db, place, name))) {
    throw invalid(field, `${address} is not on one of this Sub-account's verified sending domains: name an address on one, or leave the reply-to empty so replies come back to Conversations.`);
  }
  return address;
}

export const RECHECK_TOOL = 'email-domains.recheck';
const RECHECK_BATCH = 20;

export function senderOut(row: SenderRow, domain: DomainRow | undefined, myDefault: string | null): Sender {
  return {
    id: row.id,
    address: row.address,
    displayName: row.display_name,
    replyTo: row.reply_to,
    photoUrl: row.photo_url,
    domainId: row.domain_id,
    ready: canSend(domain),
    isSubAccountDefault: row.is_default,
    isMyDefault: myDefault === row.id,
  };
}

const WARMING = `m.sub_account_id = $1 AND m.account_id = $2 AND NOT m.test AND m.via = 'ours' AND m.purpose = 'marketing'
       AND m.from_address IN (SELECT address FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3)`;

async function usedToday(db: ClientBase, place: Place, domainId: string, now: number): Promise<number> {
  const start = new Date(Math.floor(now / DAY) * DAY);
  const row = await one<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM email_messages m
     WHERE ${WARMING}
       AND (m.status = 'queued' AND m.created_at >= $4 OR m.status IN ('sent', 'delivered', 'bounced', 'complained') AND coalesce(m.sent_at, m.created_at) >= $4)`,
    [place.subAccountId, place.accountId, domainId, start],
  );
  return Number(row?.n ?? 0);
}

export async function warmUpWait(db: ClientBase, place: Place, domain: DomainRow, email: { id: string; created_at: Date }, now: number): Promise<Date | null> {
  const warmUp = await warmUpOf(db, place, domain, now);
  if (warmUp === null) return null;
  const ahead = await one<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM email_messages m
     WHERE ${WARMING} AND m.status = 'held' AND m.due_at <= $4 AND (m.created_at, m.id) < ($5, $6)`,
    [place.subAccountId, place.accountId, domain.id, new Date(now), email.created_at, email.id],
  );
  if (warmUp.usedToday + Number(ahead?.n ?? 0) < warmUp.dailyLimit) return null;
  return new Date(Math.floor(now / DAY + 1) * DAY);
}

const warmUpDay = (domain: DomainRow, now: number): number =>
  domain.verified_at === null ? 1 : Math.max(Math.floor(now / DAY) - Math.floor(domain.verified_at.getTime() / DAY) + 1, 1);

function limitOn(domain: DomainRow, day: number): number | null {
  if (day > WARM_UP.length) return null;
  const scheduled = WARM_UP[day - 1] ?? 0;
  return domain.warm_up_cap === null || domain.warm_up_cap === undefined ? scheduled : Math.min(domain.warm_up_cap, scheduled);
}

export async function warmUpPlace(db: ClientBase, place: Place, domain: DomainRow, now: number): Promise<{ dueAt: Date; dailyLimit: number } | null> {
  if (limitOn(domain, warmUpDay(domain, now)) === null) return null;
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('email.warm-up:' || $1, 0))`, [domain.id]);
  const warmUp = await warmUpOf(db, place, domain, now);
  if (warmUp === null) return null;
  const today = Math.floor(now / DAY);
  const waiting = new Map<number, number>();
  for (const w of await rows<{ day: number; n: string }>(
    db,
    `SELECT greatest(floor(extract(epoch FROM m.due_at) / 86400)::int, $4::int) AS day, count(*) AS n FROM email_messages m
      WHERE ${WARMING} AND m.status = 'held' AND m.due_at IS NOT NULL GROUP BY 1`,
    [place.subAccountId, place.accountId, domain.id, today],
  )) waiting.set(w.day, Number(w.n));
  if (warmUp.usedToday + (waiting.get(today) ?? 0) < warmUp.dailyLimit) return null;
  for (let ahead = 1; ; ahead++) {
    const limit = limitOn(domain, warmUp.day + ahead);
    if (limit === null || (waiting.get(today + ahead) ?? 0) < limit) return { dueAt: new Date(now + ahead * DAY), dailyLimit: warmUp.dailyLimit };
  }
}

export async function warmUpOf(db: ClientBase, place: Place, domain: DomainRow, now: number) {
  const day = warmUpDay(domain, now);
  const dailyLimit = limitOn(domain, day);
  if (dailyLimit === null) return null;
  const used = await usedToday(db, place, domain.id, now);
  return {
    day,
    dailyLimit,
    usedToday: used,
    remainingToday: Math.max(dailyLimit - used, 0),
    schedule: WARM_UP.map((limit, i) => ({ day: i + 1, limit })),
  };
}

export async function domainOut(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, row: DomainRow): Promise<z.input<typeof Domain>> {
  const senders = await rows<SenderRow>(db, 'SELECT * FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3 AND deleted_at IS NULL ORDER BY created_at, id', [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  const mine = await myDefaultId(db, place, userOf(context));
  return {
    id: row.id,
    domain: row.domain,
    replyDomain: row.reply_domain,
    status: row.status,
    canSend: canSend(row),
    statusReason: row.status_reason,
    records: row.records,
    senders: senders.map((s) => senderOut(s, row, mine)),
    warmUp: row.deleted_at === null ? await warmUpOf(db, place, row, deps.now()) : null,
    checkedAt: row.checked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

export async function checkDomainRestore(db: ClientBase, place: Place, id: string, state: unknown): Promise<void> {
  const s = state as { domain?: unknown; deleted_at?: unknown } | null;
  if (s === null || typeof s.domain !== 'string' || (s.deleted_at ?? null) !== null) return;
  const clash = await domainByName(db, place, s.domain);
  if (clash && clash.id !== id) throw invalid('entryId', `${s.domain} was added again since, so this one cannot come back. Delete the other first.`);
}

export async function checkSenderRestore(db: ClientBase, place: Place, id: string, state: unknown): Promise<void> {
  const s = state as { address?: unknown; deleted_at?: unknown } | null;
  if (s === null || typeof s.address !== 'string' || (s.deleted_at ?? null) !== null) return;
  const clash = await senderByAddress(db, place, s.address);
  if (clash && clash.id !== id) throw invalid('entryId', `${s.address} was added again since, so this one cannot come back. Delete the other first.`);
}

export const sendingRef = (place: Place) => `ses:${place.subAccountId}`;

export const EMAIL_CHANNEL_ACCOUNT = 'channel-accounts.connect';

export async function connectSending(db: ClientBase, place: Place, deps: EmailDeps): Promise<void> {
  if (!deps.sending) return;
  const ref = sendingRef(place);
  if (await deps.findConnection(deps.sending.name, ref)) return;
  await addProviderConnection(db, { provider: deps.sending.name, ref, secrets: [deps.sending.signingSecret(ref)] }, SENDING);
}

const DomainName = z
  .string()
  .trim()
  .max(DOMAIN_NAME_MAX)
  .regex(new RegExp(DOMAIN_NAME.source, 'i'), { message: 'Not a domain name: give one such as acme.example.' });

export function domainTools(deps: EmailDeps): AnyTool[] {
  const create = recordTool({
    name: 'email-domains.create',
    title: 'Add a sending domain',
    description: 'Adds a domain the business owns for sending, and gives the DNS records to publish: SPF, two DKIM records pointing at our signing key, DMARC, and the MX of its reply subdomain. It cannot send until email-domains.verify finds every record.',
    input: z.object({ domain: DomainName }),
    output: Domain,
    tables: ['email_domains'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    includes: [EMAIL_CHANNEL_ACCOUNT],
    examples: [{ domain: 'news.acme-mail.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const name = lower(input.domain);
      if (!isDomainName(name)) throw invalid('domain', `${input.domain} is not a domain name: give one such as acme.example.`);
      if (await domainByName(db, place, name)) throw invalid('domain', `${name} is already added in this Sub-account.`);
      const id = uuidv7();
      await db.query(
        `INSERT INTO email_domains (sub_account_id, account_id, id, domain, reply_domain, records, status_reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [place.subAccountId, place.accountId, id, name, replyDomainOf(name), JSON.stringify(recordsFor(deps.zones, id, name)), 'The DNS records have not been checked yet: publish them and run the check.', new Date(deps.now())],
      );
      await connectSending(db, place, deps);
      await deps.sending?.domain?.(name, { accountId: place.accountId, subAccountId: place.subAccountId }).catch(() => null);
      const channel = await callTool(context, EMAIL_CHANNEL_ACCOUNT, { channel: 'email', credentials: {} });
      if (!channel.ok) throw passUp(channel);
      const row = await liveDomain(db, place, id);
      if (!row) throw new Error('the new domain is missing');
      logChange(context, DOMAIN, null, row);
      return domainOut(context, db, place, deps, row);
    },
  });

  const verify = recordTool({
    name: 'email-domains.verify',
    title: 'Check a sending domain',
    description: "Checks every DNS record of a sending domain now and stores the result. Each record shows as verified, missing or wrong, with what to publish; the domain sends only while all are verified. If a record breaks, sending stops with that reason.",
    input: z.object({ id: Id }),
    output: Domain,
    tables: ['email_domains'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveDomain(db, place, input.id, true);
      if (!before) throw notFound();
      return domainOut(context, db, place, deps, await checkAndStore(context, db, place, before));
    },
  });

  async function checkAndStore(context: ToolContext, db: ClientBase, place: Place, before: NonNullable<Awaited<ReturnType<typeof liveDomain>>>): Promise<NonNullable<Awaited<ReturnType<typeof liveDomain>>>> {
      const records = await checkRecords(deps.dns, before.records);
      const published = records.every((r) => r.status === 'verified');
      const provider = published && deps.sending?.domain ? await deps.sending.domain(before.domain, { accountId: place.accountId, subAccountId: place.subAccountId }) : ({ ready: true } as const);
      const all = published && (provider.ready || (provider.unreachable === true && before.status === 'verified'));
      const now = new Date(deps.now());
      const status = all ? 'verified' : before.verified_at !== null ? 'failing' : 'pending';
      const reason = all ? null : published && !provider.ready ? provider.reason : reasonOf(records);
      if (all && before.status !== 'verified') await db.query('SELECT public.email_domain_take($1)', [before.id]);
      await db.query(
        `UPDATE email_domains SET records = $4, status = $5, status_reason = $6, checked_at = $7, verified_at = CASE WHEN $8 THEN coalesce(verified_at, $7) ELSE verified_at END, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, before.id, JSON.stringify(records), status, reason, now, all],
      );
      const after = await liveDomain(db, place, before.id);
      if (!after) throw new Error('the domain went missing');
      logChange(context, DOMAIN, before, after);
      if (status === 'failing' && reason !== null && (before.status !== 'failing' || before.status_reason !== reason)) domainFailing(context, before, reason);
      if (status === 'verified' && before.status === 'failing') domainRestored(context, before.id);
      return after;
  }

  const recheck = recordTool({
    name: RECHECK_TOOL,
    title: 'Check held sending domains again',
    description: `For the platform's timers only: checks again every DNS record of this Sub-account's sending domains a restore held (up to ${RECHECK_BATCH} a run, the longest unchecked first), as email-domains.verify does; each that passes sends again, one that does not is checked again on the next run.`,
    input: DueEvent,
    output: z.object({ served: z.number().int().nonnegative(), waiting: z.number().int().nonnegative() }),
    tables: ['email_domains'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    principals: ['system'],
    examples: [{ eventId: EXAMPLE_ID, type: 'email-domains-recheck', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { rows: ids } = await db.query<{ id: string }>(
        `SELECT id FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND held_since IS NOT NULL
          ORDER BY rechecked_at NULLS FIRST, id LIMIT ${RECHECK_BATCH} FOR UPDATE SKIP LOCKED`,
        [place.subAccountId, place.accountId],
      );
      if (ids.length === 0) return kept(context, { served: 0, waiting: 0 });
      let served = 0;
      for (const { id } of ids) {
        const before = await liveDomain(db, place, id, true);
        if (!before) continue;
        const after = await checkAndStore(context, db, place, before);
        const ok = after.status === 'verified';
        await db.query(`UPDATE email_domains SET rechecked_at = now()${ok ? ', held_since = NULL' : ''} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
        if (ok) served++;
      }
      return { served, waiting: ids.length - served };
    },
  });

  const get = recordTool({
    name: 'email-domains.get',
    title: 'Read a sending domain',
    description: 'Reads a sending domain by its id or its name: its DNS records and their last check, whether it can send and why not, its sender addresses, and where its warm-up stands.',
    input: z.object({ id: Id.optional(), domain: z.string().min(3).optional() }),
    output: Domain,
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ domain: 'acme.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.id === undefined && input.domain === undefined) throw invalid('id', "Give the domain's id, or its name in \"domain\".");
      const row = input.id !== undefined ? await liveDomain(db, place, input.id) : await domainByName(db, place, lower(input.domain ?? ''));
      if (!row || (input.domain !== undefined && row.domain !== lower(input.domain))) throw notFound();
      return domainOut(context, db, place, deps, row);
    },
  });

  const list = recordTool({
    name: 'email-domains.list',
    title: 'List sending domains',
    description: "The Sub-account's sending domains, oldest first, each as email-domains.get reads it: its DNS records and their last check, whether it can send, its sender addresses and its warm-up.",
    input: z.object({}),
    output: z.object({ domains: z.array(Domain) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<DomainRow>(db, 'SELECT * FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id', [place.subAccountId, place.accountId]);
      const domains = [];
      for (const row of found) domains.push(await domainOut(context, db, place, deps, row));
      return { domains };
    },
  });

  const remove = recordTool({
    name: 'email-domains.delete',
    title: 'Remove a sending domain',
    description: 'Removes a sending domain and its sender addresses, so they can be added again on the domain added again; refused while an email Campaign is still to go from it, naming the Campaign. Undo brings both back with the same DNS records, so DNS needs no change.',
    input: z.object({ id: Id }),
    output: Domain,
    tables: ['email_domains', 'email_senders'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    includes: [CAMPAIGNS_USING],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveDomain(db, place, input.id, true);
      if (!before) throw notFound();
      const byDefault = await one(db, 'SELECT 1 FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3 AND is_default AND deleted_at IS NULL', [place.subAccountId, place.accountId, before.id]);
      const waiting = await rows<{ id: string }>(
        db,
        `SELECT DISTINCT m.bulk_job_id::text AS id FROM email_messages m
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.bulk_job_id IS NOT NULL AND m.status = 'held' AND m.due_at IS NOT NULL
            AND m.from_address IN (SELECT address FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3) LIMIT 200`,
        [place.subAccountId, place.accountId, before.id],
      );
      const using = await context.tools.call(CAMPAIGNS_USING, { domain: before.domain, unnamed: byDefault !== undefined, ...(waiting.length === 0 ? {} : { jobIds: waiting.map((w) => w.id) }) });
      const campaigns = using.ok ? (using.data as { campaigns: { name: string }[] }).campaigns : [];
      if (campaigns.length > 0) {
        const names = campaigns.slice(0, 5).map((c) => `'${c.name}'`).join(', ') + (campaigns.length > 5 ? ` and ${campaigns.length - 5} more` : '');
        const one_ = campaigns.length === 1;
        throw invalid('id', `${before.domain} cannot be removed while ${one_ ? 'the Campaign' : 'the Campaigns'} ${names} ${one_ ? 'is' : 'are'} still to go from it. Cancel ${one_ ? 'it' : 'them'}, or give ${one_ ? 'it' : 'them'} another sender, then remove the domain.`);
      }
      await db.query('UPDATE email_domains SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        new Date(deps.now()),
      ]);
      const after = await loadRow(db, place, DOMAIN, before.id);
      if (!after) throw new Error('the domain went missing');
      logChange(context, DOMAIN, before, after);
      const senders = await rows<SenderRow>(db, 'SELECT * FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3 AND deleted_at IS NULL FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        before.id,
      ]);
      for (const sender of senders) {
        await db.query('UPDATE email_senders SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          sender.id,
          new Date(deps.now()),
        ]);
        const gone = await loadRow(db, place, SENDER, sender.id);
        if (gone) logChange(context, SENDER, sender, gone);
      }
      return domainOut(context, db, place, deps, after as DomainRow);
    },
  });


  const warmUpSet = recordTool({
    name: 'email-domains.warm-up.set',
    title: "Set a warming domain's daily limit",
    description:
      "Sets a daily limit below a warming domain's schedule, so it sends marketing email more slowly while it warms up; null follows the schedule again. Warm-up limits cannot be raised by hand: a limit above today's scheduled one is refused, and the schedule rises on its own.",
    input: z.object({ id: Id, dailyLimit: z.number().int().nonnegative().max(1_000_000).nullable() }),
    output: Domain,
    tables: ['email_domains'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, dailyLimit: 100 }, { id: EXAMPLE_ID, dailyLimit: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveDomain(db, place, input.id, true);
      if (!before) throw notFound();
      const day = before.verified_at === null ? 1 : Math.floor((deps.now() - before.verified_at.getTime()) / DAY) + 1;
      if (day > WARM_UP.length) throw invalid('dailyLimit', `${before.domain} has finished warming up, so it has no warm-up limit to set.`);
      const scheduled = WARM_UP[Math.max(day, 1) - 1] ?? 0;
      if (input.dailyLimit !== null && input.dailyLimit > scheduled) {
        throw invalid('dailyLimit', `Warm-up limits cannot be raised by hand: day ${Math.max(day, 1)} of ${before.domain}'s warm-up allows ${scheduled} marketing emails, and the limit rises on its own schedule.`);
      }
      if ((before.warm_up_cap ?? null) === input.dailyLimit) return kept(context, await domainOut(context, db, place, deps, before));
      await db.query('UPDATE email_domains SET warm_up_cap = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        input.dailyLimit,
      ]);
      const after = await loadRow(db, place, DOMAIN, before.id);
      if (!after) throw new Error('the domain went missing');
      logChange(context, DOMAIN, before, after);
      return domainOut(context, db, place, deps, after as DomainRow);
    },
  });

  return [create, verify, get, list, remove, warmUpSet, recheck];
}

const PHOTO_BYTES = 1024 * 1024;

async function senderReply(context: ToolContext, db: ClientBase, place: Place, row: SenderRow): Promise<Sender> {
  const domain = await liveDomain(db, place, row.domain_id);
  return senderOut(row, domain, await myDefaultId(db, place, userOf(context)));
}

function checkReplyTo(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim() === '') return null;
  return addressAt('replyTo', value);
}

export function senderTools(deps: EmailDeps): AnyTool[] {
  const create = recordTool({
    name: 'email-senders.create',
    title: 'Add a sender address',
    description: 'Adds a sender address on a domain this Sub-account has verified, with the name shown beside it, an optional Reply-To and photo. It is ready to send from at once.',
    input: z.object({
      address: z.string(),
      displayName: HeaderText.trim().min(1),
      replyTo: z.string().optional(),
      photo: z.object({ fileName: z.string(), contentType: z.string(), contentBase64: z.string() }).optional(),
    }),
    output: Sender,
    tables: ['email_senders'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ address: 'hello@acme.example', displayName: 'Acme' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const address = addressAt('address', input.address);
      const domainName = address.slice(address.lastIndexOf('@') + 1);
      const domain = await domainByName(db, place, domainName);
      if (!domain || domain.status !== 'verified') {
        throw invalid('address', `${domainName} must be verified first: add it as a sending domain, publish its DNS records and run the check.`);
      }
      if (await senderByAddress(db, place, address)) throw invalid('address', `${address} is already a sender address here.`);
      const replyTo = checkReplyTo(input.replyTo);
      let photoUrl: string | null = null;
      if (input.photo) {
        if (!/^image\/(png|jpeg|gif|webp)$/i.test(input.photo.contentType)) throw invalid('photo.contentType', 'The photo must be a PNG, JPEG, GIF or WebP image.');
        const bytes = Buffer.from(input.photo.contentBase64, 'base64');
        if (bytes.length === 0) throw invalid('photo.contentBase64', 'The photo is empty.');
        if (bytes.length > PHOTO_BYTES) throw invalid('photo.contentBase64', 'The photo is over 1 MB.');
        photoUrl = `data:${input.photo.contentType.toLowerCase()};base64,${bytes.toString('base64')}`;
      }
      const id = uuidv7();
      await db.query(
        `INSERT INTO email_senders (sub_account_id, account_id, id, domain_id, address, display_name, reply_to, photo_url, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [place.subAccountId, place.accountId, id, domain.id, address, input.displayName, replyTo, photoUrl, new Date(deps.now())],
      );
      const row = await liveSender(db, place, id);
      if (!row) throw new Error('the new sender is missing');
      logChange(context, SENDER, null, row);
      return senderReply(context, db, place, row);
    },
  });

  const update = recordTool({
    name: 'email-senders.update',
    title: 'Change a sender address',
    description:
      "Changes a sender's name or Reply-To, or makes it a default: \"mine\" makes it the caller's own default, which anyone who may send in Conversations may do; \"sub-account\" makes it the Sub-account's, which needs the right to manage settings in Email. New email starts from the caller's own default, else the Sub-account's.",
    input: z.object({
      id: Id,
      displayName: HeaderText.trim().min(1).optional(),
      replyTo: z.string().nullable().optional(),
      default: z.enum(['mine', 'sub-account']).optional(),
    }),
    output: Sender,
    tables: ['email_senders', 'email_user_defaults'],
    actionClass: 'reversible',
    permission: { module: 'conversations', action: 'send' },
    examples: [{ id: EXAMPLE_ID, default: 'mine' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveSender(db, place, input.id, true);
      if (!before) throw notFound();
      const settings = input.displayName !== undefined || input.replyTo !== undefined || input.default === 'sub-account';
      if (settings) await requireSettings(context, place, "changing a sender's name, Reply-To or the Sub-account's default");
      const nextName = input.displayName ?? before.display_name;
      const nextReply = input.replyTo === undefined ? before.reply_to : checkReplyTo(input.replyTo);
      const makeDefault = input.default === 'sub-account' && !before.is_default;
      if (nextName !== before.display_name || nextReply !== before.reply_to || makeDefault) {
        if (makeDefault) {
          const others = await rows<SenderRow>(db, 'SELECT * FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND is_default AND id <> $3 FOR UPDATE', [
            place.subAccountId,
            place.accountId,
            before.id,
          ]);
          for (const other of others) {
            await db.query('UPDATE email_senders SET is_default = false, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, other.id]);
            const after = await loadRow(db, place, SENDER, other.id);
            if (after) logChange(context, SENDER, other, after);
          }
        }
        await db.query(
          'UPDATE email_senders SET display_name = $4, reply_to = $5, is_default = is_default OR $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
          [place.subAccountId, place.accountId, before.id, nextName, nextReply, makeDefault],
        );
        const after = await loadRow(db, place, SENDER, before.id);
        if (after) logChange(context, SENDER, before, after);
      }
      if (input.default === 'mine') {
        const userId = userOf(context);
        if (userId === null) throw forbidden('Only a User, or an agent acting for one, has a default sender of their own.');
        const id = derivedId('email-user-default', place.accountId, place.subAccountId, userId);
        let was = await loadRow(db, place, USER_DEFAULT, id, { lock: true });
        if (!was) {
          const added = await one<{ id: string }>(
            db,
            'INSERT INTO email_user_defaults (sub_account_id, account_id, id, user_id, sender_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id',
            [place.subAccountId, place.accountId, id, userId, before.id],
          );
          if (added) {
            const after = await loadRow(db, place, USER_DEFAULT, id);
            if (after) logChange(context, USER_DEFAULT, null, after);
              } else {
            was = await loadRow(db, place, USER_DEFAULT, id, { lock: true });
          }
        }
        if (was && (was['sender_id'] !== before.id || was['deleted_at'] !== null)) {
          await db.query('UPDATE email_user_defaults SET sender_id = $4, deleted_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
            place.subAccountId,
            place.accountId,
            id,
            before.id,
          ]);
          const after = await loadRow(db, place, USER_DEFAULT, id);
          if (after) logChange(context, USER_DEFAULT, was, after);
          }
      }
      if (!context.activity.recorded) {
        context.activity.keep();
      }
      const now = await liveSender(db, place, before.id);
      if (!now) throw new Error('the sender went missing');
      return senderReply(context, db, place, now);
    },
  });

  const remove = recordTool({
    name: 'email-senders.delete',
    title: 'Remove a sender address',
    description: 'Removes a sender address. Undo brings it back with its name and photo.',
    input: z.object({ id: Id }),
    output: Sender,
    tables: ['email_senders'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveSender(db, place, input.id, true);
      if (!before) throw notFound();
      await db.query('UPDATE email_senders SET deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        new Date(deps.now()),
      ]);
      const after = await loadRow(db, place, SENDER, before.id);
      if (!after) throw new Error('the sender went missing');
      logChange(context, SENDER, before, after);
      const domain = await liveDomain(db, place, before.domain_id);
      return senderOut(after as SenderRow, domain, await myDefaultId(db, place, userOf(context)));
    },
  });

  return [create, update, remove];
}
