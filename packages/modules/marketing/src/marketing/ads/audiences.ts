// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, actingUser, askedSelection, dbOf, findRecords, invalid, keepAskedSelection, kept, loadSmartList, notFound, one, placeOf, recordTool, rows, userSeesRecord, type Place } from '@mados/record-core';
import { NeedsPerson, notByAPerson, ToolError, uuidv7, type AnyTool, type OutsideOptions, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, type ObjectKind, type Row } from '../../objects.ts';
import { answerOf, threw, type Thrown } from '../../outside.ts';
import type { AdNetwork, HashedPerson, Refusal } from '../../providers.ts';
import { MARKETING } from '../common.ts';
import { AD_ACCOUNT, adAccountHere, adAccountRevoked, claimOnAccount, claimRow, connection, makesAdsOf, refusedBy, type AdNetworks } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const AUDIENCE: ObjectKind = {
  kind: 'ad-audience',
  table: 'ad_audiences',
  columns: ['ad_account_id', 'name', 'smart_list_id', 'source', 'external_ref', 'status', 'status_reason', 'size', 'lookalike', 'deleted_at'],
  remove: 'trash',
  stamped: true,
};

export const AUDIENCE_SYNC_DUE = 'ad-audiences.refresh';
const DAY_MS = 86_400_000;
const CONTACTS_LIST = 'contacts.list';
const CONSENT = 'consent.check.many';
const CONSENT_BATCH = 1000;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Built from one Sub-account's own Contacts." } as const;

const Audience = z.object({
  id: Id,
  adAccountId: Id,
  name: z.string(),
  smartListId: Id.nullable().describe('The smart list it is sent from; null for one the network fills itself (source).'),
  source: z.object({ kind: z.enum(['website', 'page', 'lead-form']), ref: z.string(), days: z.number().int() }).nullable().describe('What people did at the network for the network to fill it: visited the website, engaged with a page, or opened a lead form.'),
  status: z.enum(['pending', 'ready', 'failed']),
  statusReason: z.string().nullable(),
  size: z.number().int().describe('How many Contacts were sent, as hashes.'),
  lookalike: z.object({ country: z.string(), percent: z.number(), ref: z.string() }).nullable(),
  syncedAt: BoundedOffsetInstant.nullable(),
});

function audienceOut(row: Row): z.input<typeof Audience> {
  const look = row['lookalike'] as { country?: unknown; percent?: unknown; ref?: unknown } | null;
  const status = row['status'];
  return {
    id: row.id,
    adAccountId: String(row['ad_account_id']),
    name: text(row['name']),
    smartListId: typeof row['smart_list_id'] === 'string' ? row['smart_list_id'] : null,
    source: row['source'] !== null && typeof row['source'] === 'object' ? (row['source'] as { kind: 'website' | 'page' | 'lead-form'; ref: string; days: number }) : null,
    status: status === 'ready' || status === 'failed' ? status : 'pending',
    statusReason: typeof row['status_reason'] === 'string' ? row['status_reason'] : null,
    size: Number(row['size'] ?? 0),
    lookalike: look && typeof look.ref === 'string' ? { country: String(look.country), percent: Number(look.percent), ref: look.ref } : null,
    syncedAt: isoOrNull(row['synced_at']),
  };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const emailHash = (email: unknown) => (typeof email === 'string' && email.trim() !== '' ? sha256(email.trim().toLowerCase()) : null);
const phoneHash = (phone: unknown) => {
  if (typeof phone !== 'string') return null;
  const digits = phone.replace(/\D/g, '');
  return digits === '' ? null : sha256(digits);
};

async function allowedOn(context: ToolContext, contactIds: readonly string[], channel: 'email' | 'sms'): Promise<Set<string>> {
  const allowed = new Set<string>();
  for (let at = 0; at < contactIds.length; at += CONSENT_BATCH) {
    const got = await context.tools.call(CONSENT, { contactIds: contactIds.slice(at, at + CONSENT_BATCH), channel, purpose: 'marketing' });
    if (!got.ok) continue;
    for (const d of (got.data as { decisions: { contactId: string; allowed: boolean }[] }).decisions) if (d.allowed) allowed.add(d.contactId);
  }
  return allowed;
}

interface Member {
  contactId: string;
  person: HashedPerson;
}

async function listContacts(context: ToolContext, smartListId: string): Promise<Map<string, { email: unknown; phone: unknown }>> {
  const out = new Map<string, { email: unknown; phone: unknown }>();
  let cursor: string | null = null;
  do {
    const got = await context.tools.call(CONTACTS_LIST, { smartListId, limit: 500, count: false, ...(cursor === null ? {} : { cursor }) });
    if (!got.ok) {
      if (got.error.code === 'not_found') throw new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: 'smartListId', message: 'Not found.' }] });
      throw new ToolError(got.error);
    }
    const page = got.data as { contacts: { id: string; email?: unknown; phone?: unknown }[]; cursor: string | null };
    for (const c of page.contacts) out.set(c.id, { email: c.email, phone: c.phone });
    cursor = page.cursor;
  } while (cursor !== null);
  return out;
}

async function membersOf(context: ToolContext, ids: readonly string[], known: ReadonlyMap<string, { email: unknown; phone: unknown }>): Promise<Member[]> {
  const people: Member[] = [];
  for (const id of [...ids].sort()) {
    const c = known.get(id);
    if (c === undefined) continue;
    const person = { emailSha256: emailHash(c.email), phoneSha256: phoneHash(c.phone) };
    if (person.emailSha256 === null && person.phoneSha256 === null) continue;
    people.push({ contactId: id, person });
  }
  const byEmail = await allowedOn(context, people.filter((m) => m.person.emailSha256 !== null).map((m) => m.contactId), 'email');
  const bySms = await allowedOn(context, people.filter((m) => m.person.phoneSha256 !== null).map((m) => m.contactId), 'sms');
  return people.filter((m) => byEmail.has(m.contactId) || bySms.has(m.contactId));
}

async function keepMembers(db: ClientBase, place: Place, audienceId: string, members: readonly Member[]): Promise<void> {
  const ids = members.map((m) => m.contactId);
  await db.query(
    `UPDATE ad_audience_members SET email_sha256 = NULL, phone_sha256 = NULL, left_at = coalesce(left_at, now())
      WHERE sub_account_id = $1 AND account_id = $2 AND audience_id = $3 AND NOT (contact_id = ANY ($4::uuid[]))`,
    [place.subAccountId, place.accountId, audienceId, ids],
  );
  for (const m of members) {
    await db.query(
      `INSERT INTO ad_audience_members (sub_account_id, account_id, audience_id, contact_id, email_sha256, phone_sha256, left_at) VALUES ($1, $2, $3, $4, $5, $6, NULL)
       ON CONFLICT (sub_account_id, account_id, audience_id, contact_id) DO UPDATE SET email_sha256 = EXCLUDED.email_sha256, phone_sha256 = EXCLUDED.phone_sha256, left_at = NULL`,
      [place.subAccountId, place.accountId, audienceId, m.contactId, m.person.emailSha256, m.person.phoneSha256],
    );
  }
}

const externalRefOf = (audience: Row): string | null => (typeof audience['external_ref'] === 'string' ? audience['external_ref'] : null);

function namedHere(db: ClientBase, place: Place, adAccountId: string, name: string): Promise<Row | undefined> {
  return one<Row>(db, 'SELECT * FROM ad_audiences WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND lower(name) = lower($4) AND deleted_at IS NULL', [place.subAccountId, place.accountId, adAccountId, name]);
}

async function planRefresh(db: ClientBase, context: ToolContext, audienceId: string): Promise<void> {
  const now = context.now();
  await scheduleEvent(db, { key: `${AUDIENCE_SYNC_DUE}:${audienceId}`, type: 'ad-audiences.refresh-due', data: { audienceId }, at: new Date(now + DAY_MS), now, tool: AUDIENCE_SYNC_DUE });
}

async function askedContacts(context: ToolContext, place: Place, tool: string, input: unknown, ask: string, find: () => Promise<string[]>, words: (n: number) => string): Promise<string[]> {
  const agent = notByAPerson(context);
  const asked = agent ? await askedSelection(dbOf(context), place, context, { tool, ask }) : null;
  const ids = asked ?? (await find());
  if (agent && context.approved !== true) {
    if (asked === null) keepAskedSelection(context, place, { tool, input, ask, ids });
    throw new NeedsPerson('bulk-export', words(ids.length), ids.length);
  }
  return ids;
}

interface AudienceSend {
  account: Row;
  network: AdNetwork;
  token: string;
  ref: string;
  externalRef: string | null;
  name: string;
  people: HashedPerson[];
  lookalike: { country: string; percent: number } | null;
}

type AudienceAnswer = { ok: true; ref: string; lookalike: { ok: true; ref: string } | Refusal | Thrown | null } | Refusal | Thrown;

async function sendOf(context: ToolContext, db: ClientBase, networks: AdNetworks, account: Row, audience: { name: string; externalRef: string | null }, members: readonly Member[], lookalike: AudienceSend['lookalike']): Promise<AudienceSend> {
  const named = networks.get(String(account['network']));
  if (named && members.length < named.rules.minAudience && audience.externalRef === null) {
    throw invalid('smartListId', `${named.label} needs at least ${named.rules.minAudience} people in an audience; this smart list gives ${members.length}.`);
  }
  const { network, token, ref } = await connection(context, db, networks, account, 'write');
  return { account, network, token, ref, externalRef: audience.externalRef, name: audience.name, people: members.map((m) => m.person), lookalike: network.lookalike ? lookalike : null };
}

/** @outside */
async function sendToNetwork(send: AudienceSend): Promise<AudienceAnswer> {
  const { network, token, ref } = send;
  if (send.externalRef !== null) {
    const externalRef = send.externalRef;
    const replaced = await answerOf(() => network.replaceAudience(token, ref, externalRef, send.people));
    return replaced.ok ? { ok: true, ref: externalRef, lookalike: null } : replaced;
  }
  const made = await answerOf(() => network.createAudience(token, ref, send.name, send.people));
  if (!made.ok) return made;
  const look = send.lookalike;
  const lookalike = look === null ? null : await answerOf(() => (network.lookalike ? network.lookalike(token, ref, made.ref, look.country, look.percent) : Promise.resolve({ ok: false as const, reason: 'The network builds no lookalike audiences.' })));
  return { ok: true, ref: made.ref, lookalike };
}

function sendAgain(send: AudienceSend): OutsideOptions {
  return send.externalRef === null ? { again: { never: 'the ad network keeps no key of ours for a new audience, so one sent again would be made twice' } } : { again: 'checks-first' };
}

function refused(context: ToolContext, place: Place, networks: AdNetworks, account: Row, answer: Refusal | Thrown, path: string): never {
  if (threw(answer)) throw answer.thrown;
  return refusedBy(context, place, networks, account, answer, path);
}

async function recordSent(context: ToolContext, db: ClientBase, place: Place, audience: Row, members: readonly Member[], values: Record<string, unknown>): Promise<Row> {
  await keepMembers(db, place, audience.id, members);
  const { row } = await changeRow(context, db, place, AUDIENCE, audience, { status: 'ready', status_reason: null, size: members.length, ...values });
  await db.query('UPDATE ad_audiences SET synced_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, audience.id]);
  sentEvent(context, audience, members.length);
  return (await loadRow(db, place, AUDIENCE, audience.id)) ?? row;
}

function sentEvent(context: ToolContext, audience: Row, count: number): void {
  context.activity.event({ type: 'marketing.ad-audience.sent', schemaVersion: 1, data: { audienceId: audience.id, adAccountId: String(audience['ad_account_id']), count } });
}

const sendingNow = (name: string) =>
  new ToolError({ code: 'operation_in_progress', message: `The audience "${name}" is being sent to its network now; it shows in ad-audiences.list once the network answers.`, retryAfterSeconds: 120 });

export function audienceTools(networks: AdNetworks): AnyTool[] {
  const create = recordTool({
    name: 'ad-audiences.create',
    title: 'Build an ad audience from a smart list',
    description:
      "Builds a custom audience on an ad account from a smart list and sends it to the network: only SHA-256 hashes of each Contact's email and phone leave the app. Contacts you cannot see, who withdrew marketing consent on every Channel, or who were erased are left out. Sending Contacts to a network is a bulk export: it needs export in Contacts, is logged with its count, and an internal agent's waits for a person approving exactly those Contacts. It is sent again every day as the smart list stands. With lookalike, the network also builds a lookalike audience from it.",
    input: z.object({
      adAccountId: Id,
      name: z.string().trim().min(1).max(200),
      smartListId: Id,
      lookalike: z.object({ country: z.string().regex(/^[A-Z]{2}$/), percent: z.number().int().min(1).max(10) }).optional(),
    }),
    output: Audience,
    tables: ['ad_audiences', 'ad_audience_members', 'ad_accounts'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    performs: () => [{ tool: 'ad-audiences.sync', input: { id: EXAMPLE_ID } }],
    sensitive: { kind: 'bulk-export', agentsOnly: true, agentsAtRunTime: true },
    includes: [CONTACTS_LIST, CONSENT],
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, name: 'Past customers', smartListId: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const list = await loadSmartList(db, place, input.smartListId);
      if (!list) throw new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: 'smartListId', message: 'Not found.' }] });
      const taken = await namedHere(db, place, account.id, input.name);
      if (taken) {
        if (String(taken['smart_list_id']) === input.smartListId) return kept(context, audienceOut(taken));
        throw invalid('name', `An audience is already called "${input.name}" on this ad account.`);
      }
      const ask = JSON.stringify({ adAccountId: account.id, name: input.name, smartListId: input.smartListId });
      const known = await listContacts(context, input.smartListId);
      const ids = await askedContacts(context, place, 'ad-audiences.create', input, ask, () => Promise.resolve([...known.keys()].sort()), (n) => `Sending ${n} Contacts to ${String(account['name'])} as an ad audience is a bulk export; a person must approve it.`);
      const members = await membersOf(context, ids, known);
      const send = await sendOf(context, db, networks, account, { name: input.name, externalRef: null }, members, input.lookalike ?? null);
      if (!(await claimOnAccount(context, db, place, account.id, `audience:${input.name.toLowerCase()}`))) throw sendingNow(input.name);
      const madeMeanwhile = await namedHere(db, place, account.id, input.name);
      if (madeMeanwhile) {
        if (String(madeMeanwhile['smart_list_id']) === input.smartListId) return kept(context, audienceOut(madeMeanwhile));
        throw invalid('name', `An audience is already called "${input.name}" on this ad account.`);
      }
      const answer = await context.outside(() => sendToNetwork(send), sendAgain(send));
      db = dbOf(context);
      if (!answer.ok) return refused(context, place, networks, account, answer, 'smartListId');
      const look = input.lookalike && answer.lookalike?.ok === true ? { ...input.lookalike, ref: answer.lookalike.ref } : null;
      const row = await insertRow(db, place, AUDIENCE, {
        id: uuidv7(),
        ad_account_id: account.id,
        name: input.name,
        smart_list_id: input.smartListId,
        external_ref: answer.ref,
        status: 'ready',
        size: members.length,
        lookalike: look,
        synced_at: new Date(context.now()).toISOString(),
        created_by: principalOf(context),
        sees_as: actingUser(context.tenant),
      });
      logChange(context, AUDIENCE, null, row);
      await keepMembers(db, place, row.id, members);
      sentEvent(context, row, members.length);
      context.activity.event({ type: 'contacts.bulk-exported', schemaVersion: 1, data: { to: `ad-audience:${row.id}`, count: members.length } });
      await planRefresh(db, context, row.id);
      return audienceOut(row);
    },
  });

  const sync = recordTool({
    name: 'ad-audiences.sync',
    title: 'Send an ad audience to the network again',
    description:
      'Sends an audience again as its smart list stands now (Contacts you can see, not withdrawn on every Channel, not erased), as hashes only; one who left leaves the audience at the network. A bulk export, logged with its count; an internal agent\'s waits for a person approving exactly those Contacts.',
    input: z.object({ id: Id }),
    output: Audience,
    tables: ['ad_audiences', 'ad_audience_members'],
    actionClass: 'irreversible',
    undo: { none: 'What reached the network stays there until the next send.' },
    permission: { module: 'contacts', action: 'export' },
    sensitive: { kind: 'bulk-export', agentsOnly: true, agentsAtRunTime: true },
    includes: [CONTACTS_LIST, CONSENT],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const audience = await loadRow(db, place, AUDIENCE, input.id);
      if (!audience || audience['deleted_at'] !== null) throw notFound();
      const account = await adAccountHere(context, db, place, networks, String(audience['ad_account_id']));
      if (typeof audience['smart_list_id'] !== 'string') throw invalid('id', 'Its network fills this audience itself from what people did there; nothing is sent to it.');
      const ask = JSON.stringify({ id: audience.id, version: Number(audience['version']) });
      const known = await listContacts(context, String(audience['smart_list_id']));
      const ids = await askedContacts(context, place, 'ad-audiences.sync', input, ask, () => Promise.resolve([...known.keys()].sort()), (n) => `Sending ${n} Contacts to ${String(account['name'])} again is a bulk export; a person must approve it.`);
      const members = await membersOf(context, ids, known);
      const send = await sendOf(context, db, networks, account, { name: text(audience['name']), externalRef: externalRefOf(audience) }, members, null);
      if (!(await claimRow(context, db, place, 'ad_audiences', audience.id))) throw sendingNow(text(audience['name']));
      const answer = await context.outside(() => sendToNetwork(send), sendAgain(send));
      db = dbOf(context);
      const now = await loadRow(db, place, AUDIENCE, input.id, true);
      if (!now || now['deleted_at'] !== null) throw notFound();
      if (!answer.ok) return refused(context, place, networks, account, answer, 'id');
      const row = await recordSent(context, db, place, now, members, { external_ref: answer.ref });
      context.activity.event({ type: 'contacts.bulk-exported', schemaVersion: 1, data: { to: `ad-audience:${row.id}`, count: members.length } });
      return audienceOut(row);
    },
  });

  const list = recordTool({
    name: 'ad-audiences.list',
    title: 'List ad audiences',
    description: "The Sub-account's ad audiences: each one's smart list, size as last sent, status and lookalike.",
    input: z.object({ adAccountId: Id.optional() }),
    output: z.object({ audiences: z.array(Audience) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.adAccountId !== undefined) await adAccountHere(context, db, place, networks, input.adAccountId);
      const found = await rows<Row>(db, 'SELECT * FROM ad_audiences WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR ad_account_id = $3) ORDER BY created_at, id', [
        place.subAccountId,
        place.accountId,
        input.adAccountId ?? null,
      ]);
      return { audiences: found.map(audienceOut) };
    },
  });

  const refresh = recordTool({
    name: AUDIENCE_SYNC_DUE,
    title: 'Send an ad audience again each day',
    description: "For the platform's timers only: every day an audience is sent again as its smart list stands, read as its creator may see it, so Contacts who left, withdrew consent everywhere or were erased leave it.",
    input: DueEvent,
    output: z.object({ audienceId: Id.nullable(), size: z.number().int() }),
    tables: ['ad_audiences', 'ad_audience_members'],
    actionClass: 'irreversible',
    undo: { none: 'What reached the network stays there until the next send.' },
    principals: ['system'],
    platformCalls: [CONTACTS_LIST, CONSENT],
    permission: { module: 'contacts', action: 'export' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'ad-audiences.refresh-due', recordKind: null, recordId: null, data: { audienceId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { audienceId: null, size: 0 };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['audienceId'] === 'string' && Id.safeParse(input.data['audienceId']).success ? input.data['audienceId'] : null;
      if (id === null) return kept(context, none);
      const audience = await loadRow(db, place, AUDIENCE, id);
      if (!audience || audience['deleted_at'] !== null) return kept(context, { audienceId: id, size: 0 });
      if (typeof audience['smart_list_id'] !== 'string') return kept(context, { audienceId: id, size: 0 });
      await planRefresh(db, context, id);
      const account = await loadRow(db, place, AD_ACCOUNT, String(audience['ad_account_id']));
      if (!account || account['status'] !== 'connected') return kept(context, { audienceId: id, size: Number(audience['size']) });
      if (makesAdsOf(account) === 'no') {
        const label = networks.get(String(account['network']))?.label ?? String(account['network']);
        const reason = `${String(account['name'])} may only read ads at ${label}, so this audience is not sent there and ${label} keeps it as it was last sent. Connect the ad account again with the right to manage ads.`;
        await changeRow(context, db, place, AUDIENCE, audience, { status: 'failed', status_reason: reason }, { observed: true });
        return context.activity.recorded ? { audienceId: id, size: Number(audience['size']) } : kept(context, { audienceId: id, size: Number(audience['size']) });
      }
      const creator = String(audience['created_by']);
      const userId = typeof audience['sees_as'] === 'string' ? audience['sees_as'] : creator.startsWith('user:') ? creator.slice(5) : null;
      const known = await listContacts(context, String(audience['smart_list_id']));
      const ids = await seenBy(db, place, [...known.keys()], userId);
      const members = await membersOf(context, ids, known);
      const send = await sendOf(context, db, networks, account, { name: text(audience['name']), externalRef: externalRefOf(audience) }, members, null);
      if (!(await claimRow(context, db, place, 'ad_audiences', id))) return kept(context, { audienceId: id, size: Number(audience['size']) });
      const answer = await context.outside(() => sendToNetwork(send), sendAgain(send));
      const tx = dbOf(context);
      const now = await loadRow(tx, place, AUDIENCE, id, true);
      if (!now || now['deleted_at'] !== null) return kept(context, { audienceId: id, size: 0 });
      if (!answer.ok) {
        if (answer.revoked === true) adAccountRevoked(context, place, networks, account, answer.reason);
        else await changeRow(context, tx, place, AUDIENCE, now, { status: 'failed', status_reason: answer.reason });
        return context.activity.recorded ? { audienceId: id, size: Number(now['size']) } : kept(context, { audienceId: id, size: Number(now['size']) });
      }
      const row = await recordSent(context, tx, place, now, members, { external_ref: answer.ref });
      return { audienceId: row.id, size: members.length };
    },
  });

  const fromActivity = recordTool({
    name: 'ad-audiences.activity.create',
    title: 'Make an ad audience from what people did',
    description:
      "Makes an audience the ad account's network fills itself from what people did there over the last days: visited the website (source website, ref the dataset from ad-accounts.datasets), engaged with a page (page, the page's ref) or opened or sent a lead form (lead-form, the form's ref from ad-leads.forms.list). No Contact leaves the app. Use it in ad-sets.create's audienceId.",
    input: z.object({
      adAccountId: Id,
      name: z.string().trim().min(1).max(200),
      source: z.object({ kind: z.enum(['website', 'page', 'lead-form']), ref: z.string().min(1).max(200), days: z.number().int().min(1).max(365).describe('How far back, at most 180 at most networks.') }),
    }),
    output: Audience,
    tables: ['ad_audiences', 'ad_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'The audience stays at the network; it is not used until an Ad set names it.' },
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ adAccountId: EXAMPLE_ID, name: 'Visited in the last 30 days', source: { kind: 'website', ref: '1234567890', days: 30 } }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const account = await adAccountHere(context, db, place, networks, input.adAccountId);
      const network = networks.get(String(account['network']));
      if (!network?.createSourceAudience) throw invalid('source', `${network?.label ?? 'This network'} makes no audiences from what people did there.`);
      const make = network.createSourceAudience.bind(network);
      const taken = await one<Row>(db, 'SELECT * FROM ad_audiences WHERE sub_account_id = $1 AND account_id = $2 AND ad_account_id = $3 AND lower(name) = lower($4) AND deleted_at IS NULL', [place.subAccountId, place.accountId, account.id, input.name]);
      if (taken) {
        if (sameStored(taken['source'], input.source)) return kept(context, audienceOut(taken));
        throw invalid('name', 'An audience of this ad account already has that name.');
      }
      const { token, ref } = await connection(context, db, networks, account, 'write');
      if (!(await claimOnAccount(context, db, place, account.id, `audience:${input.name.toLowerCase()}`))) throw new ToolError({ code: 'operation_in_progress', message: 'This audience is being made at the network now; try again in two minutes.' });
      const answer = await context.outside(() => make(token, ref, input.name, input.source), { again: 'checks-first' });
      db = dbOf(context);
      if (!answer.ok) refusedBy(context, place, networks, account, answer, 'source');
      const row = await insertRow(db, place, AUDIENCE, {
        id: uuidv7(),
        ad_account_id: account.id,
        name: input.name,
        smart_list_id: null,
        source: input.source,
        external_ref: answer.ref,
        status: 'ready',
        created_by: principalOf(context),
      });
      logChange(context, AUDIENCE, null, row);
      return audienceOut(row);
    },
  });

  const remove = recordTool({
    name: 'ad-audiences.delete',
    title: 'Delete an ad audience',
    description:
      "Deletes an audience: it is removed at its network for good, with the lookalike made from it, then the hashes of its people are dropped here and it is sent no more. Refused while an Ad set here that has not ended uses it: give that Ad set another audience, or delete it, first. A refusal is the network's, and nothing changes here. Logged; it cannot be undone.",
    input: z.object({ id: Id }),
    output: Audience,
    tables: ['ad_audiences', 'ad_audience_members'],
    actionClass: 'irreversible',
    undo: { none: 'An audience removed at its network cannot be put back there; build it again with ad-audiences.create.' },
    permission: { module: MARKETING, action: 'delete' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const audience = await loadRow(db, place, AUDIENCE, input.id, true);
      if (!audience || audience['deleted_at'] !== null) throw notFound();
      const account = await adAccountHere(context, db, place, networks, String(audience['ad_account_id']));
      const using = await rows<{ name: string }>(db, "SELECT name FROM ad_sets WHERE sub_account_id = $1 AND account_id = $2 AND audience_id = $3 AND deleted_at IS NULL AND delivery <> 'ended' ORDER BY name LIMIT 3", [
        place.subAccountId,
        place.accountId,
        audience.id,
      ]);
      if (using.length > 0) throw invalid('id', `${using.map((u) => `"${u.name}"`).join(', ')} ${using.length > 1 ? 'use' : 'uses'} this audience: give ${using.length > 1 ? 'them' : 'it'} another audience, or delete ${using.length > 1 ? 'them' : 'it'}, first.`);
      const look = (audience['lookalike'] as { ref?: unknown } | null)?.ref;
      const external = externalRefOf(audience);
      const refs: { ref: string; made: 'people' | 'source' }[] = [...(typeof look === 'string' ? [{ ref: look, made: 'source' as const }] : []), ...(external === null ? [] : [{ ref: external, made: typeof audience['smart_list_id'] === 'string' ? ('people' as const) : ('source' as const) }])];
      if (refs.length > 0) {
        const { network, token, ref } = await connection(context, db, networks, account, 'write');
        const answer = await context.outside(async (): Promise<{ ok: true } | Refusal> => {
          for (const r of refs) {
            const done = await network.removeAudience(token, ref, r.ref, r.made);
            if (!done.ok) return done;
          }
          return { ok: true };
        }, { again: 'checks-first' });
        db = dbOf(context);
        if (!answer.ok) refusedBy(context, place, networks, account, answer, 'id');
      }
      const now = await loadRow(db, place, AUDIENCE, input.id, true);
      if (!now || now['deleted_at'] !== null) throw notFound();
      await keepMembers(db, place, now.id, []);
      const { row } = await changeRow(context, db, place, AUDIENCE, now, { deleted_at: new Date(context.now()).toISOString() });
      return audienceOut(row);
    },
  });

  return [create, sync, list, refresh, fromActivity, remove];
}

async function seenBy(db: ClientBase, place: Place, ids: readonly string[], userId: string | null): Promise<string[]> {
  if (userId === null) return [...ids];
  const found = await findRecords(db, place, ids);
  const out: string[] = [];
  for (const id of ids) {
    const r = found.get(id);
    if (r && (await userSeesRecord(db, place, userId, { ownerId: r.ownerId, followerIds: r.followerIds }))) out.push(id);
  }
  return out;
}
