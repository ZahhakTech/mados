// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { reportSenderResumed } from '@mados/engine';
import { canSee, dbOf, EXAMPLE_ID, findRecords, Id, invalid, listParam, notFound, one, placeOf, type Place, recordTool, rows, kept } from '@mados/record-core';
import { HIDDEN_ADDRESS, hiddenAddresses, withoutAddresses, withoutCopyAddresses } from '@mados/shared';
import { queryBoolean, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { marketingResumed } from '../attention.ts';
import { addressKey, contactOf, offsetOf, seesContact, userOf } from '../common.ts';
import { loadRow, logChange, DOMAIN, SUPPRESSION, type Row } from '../objects.ts';
import type { EmailDeps } from '../providers.ts';
import { DomainHealth, EmailEvent, EmailRecord, EmailStatus, Instant, page, PageInput, Suppression } from '../schemas.ts';
import { emailOut, type EmailRow } from './sending.ts';

async function seesEmail(context: ToolContext, db: ClientBase, place: Place, row: EmailRow): Promise<boolean> {
  if (row.mailbox_id !== null && row.via === 'mailbox') {
    const box = await one<{ owner_id: string; visibility: string; status: string }>(db, 'SELECT owner_id, visibility, status FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      row.mailbox_id,
    ]);
    if (box && box.visibility === 'private' && box.status !== 'disconnected' && box.owner_id !== userOf(context)) return false;
  }
  return seesContact(context, db, place, row.contact_id);
}

interface BulkResult {
  id: string;
  contact_id: string | null;
  track_opens: boolean;
  track_clicks: boolean;
  events_purged: boolean;
  went: boolean;
  delivered: boolean;
  hard_bounced: boolean;
  soft_bounced: boolean;
  bounced: boolean;
  complained: boolean;
  unsubscribed: boolean;
  human_open: boolean;
  machine_open: boolean;
  human_click: boolean;
  machine_click: boolean;
  human_opens: number;
  human_clicks: number;
  kept_facts: KeptFacts;
  waits_on: string | null;
}

interface KeptFacts {
  delivered?: boolean;
  humanOpen?: boolean;
  machineOpen?: boolean;
  humanClick?: boolean;
  machineClick?: boolean;
  links?: Record<string, { human?: boolean; machine?: boolean }>;
}

async function seenResults(context: ToolContext, db: ClientBase, place: Place, jobIds: readonly string[]): Promise<BulkResult[]> {
  if (jobIds.length === 0 || jobIds.length > 50) throw invalid('bulkJobIds', 'Name between 1 and 50 bulk sends.');
  const found = await rows<BulkResult>(
    db,
    `SELECT m.id, m.contact_id, m.track_opens, m.track_clicks, m.events_purged, m.kept_facts,
            CASE WHEN m.status = 'held' AND m.block_reason = 'warm-up' AND m.due_at IS NOT NULL THEN to_char(m.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') END AS waits_on,
            m.status IN ('sent', 'delivered', 'bounced', 'complained') AS went,
            (m.status = 'delivered' OR bool_or(e.type = 'delivered')) AS delivered,
            (m.status = 'bounced' OR coalesce(bool_or(e.type = 'bounced' AND coalesce(e.bounce_kind, '') <> 'temporary'), false)) AS hard_bounced,
            (coalesce(m.bounce->>'kind', '') = 'temporary' OR coalesce(bool_or(e.type = 'bounced' AND e.bounce_kind = 'temporary'), false)) AS soft_bounced,
            (m.status = 'complained' OR bool_or(e.type = 'complained')) AS complained,
            coalesce(bool_or(e.type = 'unsubscribed'), false) AS unsubscribed,
            coalesce(bool_or(e.type = 'opened' AND NOT e.automated), false) AS human_open,
            coalesce(bool_or(e.type = 'opened' AND e.automated), false) AS machine_open,
            coalesce(bool_or(e.type = 'clicked' AND NOT e.automated), false) AS human_click,
            coalesce(bool_or(e.type = 'clicked' AND e.automated), false) AS machine_click,
            count(e.id) FILTER (WHERE e.type = 'opened' AND NOT e.automated)::int AS human_opens,
            count(e.id) FILTER (WHERE e.type = 'clicked' AND NOT e.automated)::int AS human_clicks
       FROM email_messages m
       LEFT JOIN email_events e ON e.sub_account_id = m.sub_account_id AND e.account_id = m.account_id AND e.email_id = m.id
      WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.bulk_job_id = ANY ($3::uuid[])
      GROUP BY m.sub_account_id, m.account_id, m.id`,
    [place.subAccountId, place.accountId, jobIds],
  );
  const contactIds = [...new Set(found.flatMap((r) => (r.contact_id === null ? [] : [r.contact_id])))];
  const records = await findRecords(db, place, contactIds);
  return found
    .map((r) => {
      const delivered = r.delivered === true;
      const hard = r.hard_bounced === true;
      const soft = !hard && r.soft_bounced === true && !delivered && r.kept_facts.delivered !== true;
      return { ...r, delivered, hard_bounced: hard, soft_bounced: soft, bounced: hard || soft, complained: r.complained === true };
    })
    .filter((r) => {
      if (r.contact_id === null) return true;
      const record = records.get(r.contact_id);
      return record === undefined || canSee(context, record);
    });
}

export async function seenEmails(context: ToolContext, place: Place, ids: readonly string[]): Promise<Set<string>> {
  const db = dbOf(context);
  const found = await rows<EmailRow>(db, 'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, ids]);
  const out = new Set<string>();
  for (const row of found) if (await seesEmail(context, db, place, row)) out.add(row.id);
  return out;
}

async function visibleEmail(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<EmailRow> {
  const row = await one<EmailRow>(db, 'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
  if (!row || !(await seesEmail(context, db, place, row))) throw notFound();
  return row;
}

function emailsShown(context: ToolContext): (row: EmailRow) => z.input<typeof EmailRecord> {
  const hidden = hiddenAddresses(context.visibility.hiddenFields).email;
  return (row) => {
    const out = emailOut(row);
    if (!hidden) return out;
    const copies = [...row.cc_addresses, ...(row.bcc_addresses ?? []), ...out.notSentTo.map((copy) => copy.address)];
    return {
      ...out,
      to: out.to.map(() => HIDDEN_ADDRESS),
      replyTo: out.replyTo === null ? null : HIDDEN_ADDRESS,
      statusDetail: out.statusDetail === null ? null : withoutAddresses(withoutCopyAddresses(out.statusDetail, copies), out.to),
      notSentTo: out.notSentTo.map((copy) => ({ ...copy, address: HIDDEN_ADDRESS })),
    };
  };
}

async function eventsOf(db: ClientBase, place: Place, emailId: string) {
  const found = await rows<{ id: string; type: z.infer<typeof EmailEvent>['type']; at: Date; automated: boolean; bounce_kind: string | null; url: string | null }>(
    db,
    'SELECT id, type, at, automated, bounce_kind, url FROM email_events WHERE sub_account_id = $1 AND account_id = $2 AND email_id = $3 ORDER BY at, id',
    [place.subAccountId, place.accountId, emailId],
  );
  return found.map((e) => ({ id: e.id, type: e.type, at: e.at.toISOString(), automated: e.automated, bounceKind: e.bounce_kind as never, url: e.url }));
}

const WRITTEN_ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function emailLoggedAs(context: ToolContext, _place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  if (!(hidden.has('email') || hiddenAddresses(context.visibility.hiddenFields).email) || snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return Promise.resolve(snapshot);
  const state = snapshot as Record<string, unknown>;
  const to = Array.isArray(state['to_addresses']) ? state['to_addresses'].filter((a): a is string => typeof a === 'string') : [];
  const from = typeof state['from_address'] === 'string' ? state['from_address'].toLowerCase() : null;
  const words = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const written = [...new Set(value.match(WRITTEN_ADDRESS) ?? [])].filter((a) => a.toLowerCase() !== from);
    return withoutAddresses(withoutCopyAddresses(value, written), [...to, ...written]);
  };
  return Promise.resolve({
    ...state,
    ...(Array.isArray(state['to_addresses']) ? { to_addresses: state['to_addresses'].map(() => HIDDEN_ADDRESS) } : {}),
    status_detail: words(state['status_detail']),
    block_reason: words(state['block_reason']),
  });
}

export function logTools(): AnyTool[] {
  const list = recordTool({
    name: 'email-logs.list',
    title: 'Search the email log',
    description: 'Searches the emails of the Sub-account, newest first: by recipient, sender or subject (q), status and when they were sent. Only emails the caller may see come back.',
    input: z.object({
      q: z.string().optional(),
      recipient: z.string().optional(),
      sender: z.string().optional(),
      status: listParam(EmailStatus).optional(),
      sentAfter: Instant.optional(),
      sentBefore: Instant.optional(),
      ...PageInput,
    }),
    output: page('emails', EmailRecord),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ status: ['bounced'], limit: 50 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.sentAfter !== undefined && input.sentBefore !== undefined && Date.parse(input.sentBefore) < Date.parse(input.sentAfter)) {
        throw invalid('sentBefore', `The date range ends (${input.sentBefore}) before it starts (${input.sentAfter}).`);
      }
      const hidesEmail = hiddenAddresses(context.visibility.hiddenFields).email;
      if (hidesEmail && input.recipient !== undefined) throw invalid('recipient', "Your Role hides Contacts' email addresses, so the email log cannot be searched by recipient.");
      const shown = emailsShown(context);
      const limit = input.limit ?? 50;
      let offset = offsetOf(input.cursor);
      const q = input.q?.trim() ? `%${input.q.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const statuses = input.status === undefined ? null : [input.status].flat();
      const out: EmailRow[] = [];
      const BATCH = 200;
      for (;;) {
        const batch = await rows<EmailRow>(
          db,
          `SELECT * FROM email_messages
           WHERE sub_account_id = $1 AND account_id = $2
             AND ($3::text IS NULL OR $3 = ANY (to_addresses))
             AND ($4::text IS NULL OR from_address = $4)
             AND ($5::text[] IS NULL OR status = ANY ($5))
             AND ($6::timestamptz IS NULL OR coalesce(sent_at, created_at) >= $6)
             AND ($7::timestamptz IS NULL OR coalesce(sent_at, created_at) <= $7)
             AND ($8::text IS NULL OR lower(subject) LIKE $8 OR from_address LIKE $8 OR (NOT $11 AND EXISTS (SELECT 1 FROM unnest(to_addresses) a WHERE a LIKE $8)))
           ORDER BY created_at DESC, id DESC LIMIT $9 OFFSET $10`,
          [place.subAccountId, place.accountId, input.recipient ? addressKey(input.recipient) : null, input.sender ? addressKey(input.sender) : null, statuses, input.sentAfter ?? null, input.sentBefore ?? null, q, BATCH, offset, hidesEmail],
        );
        for (const [i, row] of batch.entries()) {
          if (out.length === limit) {
            return { emails: out.map(shown), cursor: String(offset + i) };
          }
          if (await seesEmail(context, db, place, row)) out.push(row);
        }
        offset += batch.length;
        if (batch.length < BATCH) return { emails: out.map(shown), cursor: null };
      }
    },
  });

  const get = recordTool({
    name: 'email-logs.get',
    title: "Read one email's log",
    description: 'Reads one email: who it went to and from, its status and why, its provider id, and every event the provider reported.',
    input: z.object({ id: Id }),
    output: EmailRecord.extend({ events: z.array(EmailEvent) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleEmail(context, db, place, input.id);
      return { ...emailsShown(context)(row), events: await eventsOf(db, place, row.id) };
    },
  });

  const events = recordTool({
    name: 'email-events.list',
    title: "List an email's events",
    description: 'Lists what the provider reported about one email: accepted, delivered, deferred, bounced, complained, unsubscribed, opened and clicked, each with its time. Opens and clicks by security scanners are marked automated.',
    input: z.object({ emailId: Id }),
    output: z.object({ events: z.array(EmailEvent), tracking: z.object({ opens: z.enum(['tracked', 'not-tracked']), clicks: z.enum(['tracked', 'not-tracked']) }) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ emailId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleEmail(context, db, place, input.emailId);
      const tracked = (on: boolean) => (on ? ('tracked' as const) : ('not-tracked' as const));
      return { events: await eventsOf(db, place, row.id), tracking: { opens: tracked(row.track_opens), clicks: tracked(row.track_clicks) } };
    },
  });

  const summary = recordTool({
    name: 'email-logs.summary',
    title: "Read a bulk send's email results",
    description:
      "What the emails of one or more bulk sends (records.bulk.start's jobs, such as an email Campaign's) came to, counted per email: delivered, opened, clicked, bounced, unsubscribed and complained, opens and clicks by people apart from those a machine made (a mail scanner or privacy proxy), and each link's clicks. opened and clicked count each email once (unique); opens and clicks give unique and total (every open and click a person made, so one email opened three times counts three). openTracking and clickTracking say whether any of them was tracked, so an untracked figure reads as not tracked rather than 0; deliveredOpenTracked and deliveredClickTracked are the delivered emails each was tracked for, which open and click rates are taken over. Only emails to Contacts the caller may see count.",
    input: z.object({ bulkJobIds: listParam(Id) }),
    output: z.object({
      emails: z.number().int().describe('The emails the sends made for their recipients, whether each went or not (blocked, held, failed and cancelled ones too).'),
      sent: z.number().int().describe('Emails that went to the receiving server (not blocked, held, failed or cancelled), as email-logs.stats counts them: what delivery and bounce rates are taken of.'),
      delivered: z.number().int(),
      opened: z.number().int(),
      clicked: z.number().int(),
      opens: z.object({ unique: z.number().int(), total: z.number().int() }).describe("People's opens: unique (emails opened at least once, as opened) and total (every open; short when expired)."),
      clicks: z.object({ unique: z.number().int(), total: z.number().int() }).describe("People's clicks: unique (emails clicked at least once, as clicked) and total (every click on any link; short when expired)."),
      bounced: z.number().int(),
      bounces: z.object({ hard: z.number().int(), soft: z.number().int() }).describe('The bounced emails apart: hard (the address does not exist, or refuses for good) and soft (a full mailbox, a busy server; never delivered after).'),
      unsubscribed: z.number().int(),
      complained: z.number().int(),
      machineOpens: z.number().int(),
      machineClicks: z.number().int(),
      openTracking: z.boolean(),
      clickTracking: z.boolean(),
      deliveredOpenTracked: z.number().int().describe('Delivered emails sent with open tracking on: what an open rate is taken of, so an email whose opens could not be seen never counts as unopened.'),
      deliveredClickTracked: z.number().int().describe('Delivered emails sent with click tracking on: what a click rate is taken of.'),
      expired: z.boolean(),
      links: z.array(z.object({ url: z.string(), clicks: z.number().int(), machineClicks: z.number().int() })),
      waiting: z
        .array(z.object({ date: z.string(), emails: z.number().int() }))
        .describe('The emails held while their sending domain warms up, by the day (UTC) each part goes, soonest first; empty when none waits.'),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ bulkJobIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const results = await seenResults(context, db, place, input.bulkJobIds);
      const count = (test: (r: BulkResult) => boolean) => results.filter(test).length;
      const clicks = await rows<{ email_id: string; url: string; human: boolean; machine: boolean }>(
        db,
        `SELECT e.email_id, e.url, bool_or(NOT e.automated) AS human, bool_or(e.automated) AS machine FROM email_events e
          WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.type = 'clicked' AND e.url IS NOT NULL AND e.email_id = ANY ($3::uuid[])
          GROUP BY e.email_id, e.url`,
        [place.subAccountId, place.accountId, results.map((r) => r.id)],
      );
      const perEmail = new Map<string, { url: string; human: boolean; machine: boolean }>();
      const clickOn = (emailId: string, url: string, human: boolean, machine: boolean) => {
        const key = JSON.stringify([emailId, url]);
        const was = perEmail.get(key);
        perEmail.set(key, { url, human: human || (was?.human ?? false), machine: machine || (was?.machine ?? false) });
      };
      for (const c of clicks) clickOn(c.email_id, c.url, c.human, c.machine);
      for (const r of results) for (const [url, link] of Object.entries(r.kept_facts.links ?? {})) clickOn(r.id, url, link.human === true, link.machine === true);
      const links = new Map<string, { url: string; clicks: number; machineClicks: number }>();
      for (const c of perEmail.values()) {
        const link = links.get(c.url) ?? { url: c.url, clicks: 0, machineClicks: 0 };
        if (c.human) link.clicks++;
        else if (c.machine) link.machineClicks++;
        links.set(c.url, link);
      }
      const kept = (r: BulkResult) => r.kept_facts;
      const delivered = (r: BulkResult) => r.delivered || kept(r).delivered === true;
      const humanOpen = (r: BulkResult) => r.human_open || kept(r).humanOpen === true;
      const humanClick = (r: BulkResult) => r.human_click || kept(r).humanClick === true;
      const totalOf = (n: (r: BulkResult) => number, once: (r: BulkResult) => boolean) => results.reduce((sum, r) => sum + Math.max(n(r), once(r) ? 1 : 0), 0);
      const waiting = new Map<string, number>();
      for (const r of results) if (r.waits_on !== null) waiting.set(r.waits_on, (waiting.get(r.waits_on) ?? 0) + 1);
      return {
        waiting: [...waiting].sort(([a], [b]) => a.localeCompare(b)).map(([date, emails]) => ({ date, emails })),
        emails: results.length,
        sent: count((r) => r.went),
        delivered: count(delivered),
        opened: count(humanOpen),
        clicked: count(humanClick),
        opens: { unique: count(humanOpen), total: totalOf((r) => r.human_opens, humanOpen) },
        clicks: { unique: count(humanClick), total: totalOf((r) => r.human_clicks, humanClick) },
        bounced: count((r) => r.bounced),
        bounces: { hard: count((r) => r.hard_bounced), soft: count((r) => r.soft_bounced) },
        unsubscribed: count((r) => r.unsubscribed),
        complained: count((r) => r.complained),
        machineOpens: count((r) => (r.machine_open || kept(r).machineOpen === true) && !humanOpen(r)),
        machineClicks: count((r) => (r.machine_click || kept(r).machineClick === true) && !humanClick(r)),
        openTracking: results.some((r) => r.track_opens),
        clickTracking: results.some((r) => r.track_clicks),
        deliveredOpenTracked: count((r) => delivered(r) && r.track_opens),
        deliveredClickTracked: count((r) => delivered(r) && r.track_clicks),
        expired: results.some((r) => r.events_purged),
        links: [...links.values()].sort((a, b) => b.clicks - a.clicks || a.url.localeCompare(b.url)),
      };
    },
  });

  const recipients = recordTool({
    name: 'email-logs.recipients',
    title: "Who a bulk send's emails reached",
    description:
      "The Contacts of one or more bulk sends' emails who opened, clicked (a link, when url names it), bounced or unsubscribed, or who were delivered and never opened (not-opened), for a follow-up such as sending again to those who did not open. Opens and clicks a machine made do not count. expired says some emails' opens and clicks were removed by the retention run, so the answer is short. Only Contacts the caller may see.",
    input: z.object({
      bulkJobIds: listParam(Id),
      event: z.enum(['opened', 'clicked', 'bounced', 'unsubscribed', 'not-opened']),
      url: z.string().max(4_000).optional(),
    }),
    output: z.object({ contactIds: z.array(Id), expired: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ bulkJobIds: [EXAMPLE_ID], event: 'not-opened' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.url !== undefined && input.event !== 'clicked') throw invalid('url', 'Only clicks are on a link.');
      const results = await seenResults(context, db, place, input.bulkJobIds);
      let chosen: BulkResult[];
      if (input.event === 'clicked' && input.url !== undefined) {
        const on = await rows<{ email_id: string }>(
          db,
          `SELECT DISTINCT email_id FROM email_events WHERE sub_account_id = $1 AND account_id = $2 AND type = 'clicked' AND NOT automated AND url = $3 AND email_id = ANY ($4::uuid[])`,
          [place.subAccountId, place.accountId, input.url, results.map((r) => r.id)],
        );
        const ids = new Set(on.map((r) => r.email_id));
        chosen = results.filter((r) => ids.has(r.id));
      } else {
        const test: Record<typeof input.event, (r: BulkResult) => boolean> = {
          opened: (r) => r.human_open,
          clicked: (r) => r.human_click,
          bounced: (r) => r.bounced,
          unsubscribed: (r) => r.unsubscribed,
          'not-opened': (r) => r.delivered && !r.human_open,
        };
        chosen = results.filter(test[input.event]);
      }
      const contactIds = [...new Set(chosen.flatMap((r) => (r.contact_id === null ? [] : [r.contact_id])))];
      return { contactIds, expired: results.some((r) => r.events_purged) };
    },
  });

  const wentOut = recordTool({
    name: 'email-logs.went-out',
    title: 'Read whether any email of bulk sends went out or waits to go',
    description:
      "Use this to tell, inside an email Campaign's delete, whether any email of its bulk sends (records.bulk.start's jobs) ever went to the provider (wentOut: sent, delivered, bounced or complained) and whether any still waits to go (waiting: queued for the provider, held for a later day by a domain's warm-up, scheduled, or held until sending resumes or a person approves), whoever it went to. It names no email, Contact or count, and is never called on its own.",
    input: z.object({ bulkJobIds: z.array(Id).min(1).max(50) }),
    output: z.object({ wentOut: z.boolean(), waiting: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    nestedIn: ['email-campaigns.delete', 'email-campaigns.cancel'],
    examples: [{ bulkJobIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const found = await one<{ went: boolean; waiting: boolean }>(
        dbOf(context),
        `SELECT EXISTS (SELECT 1 FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND bulk_job_id = ANY ($3::uuid[])
            AND (status IN ('sent', 'delivered', 'bounced', 'complained') OR sent_at IS NOT NULL)) AS went,
          EXISTS (SELECT 1 FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND bulk_job_id = ANY ($3::uuid[])
            AND status IN ('queued', 'held') AND sent_at IS NULL) AS waiting`,
        [place.subAccountId, place.accountId, input.bulkJobIds],
      );
      return { wentOut: found?.went === true, waiting: found?.waiting === true };
    },
  });

  return [list, get, events, summary, recipients, wentOut];
}

interface SuppressionRow extends Row {
  address: string;
  scope: 'platform' | 'sending-business';
  reason: 'bounce' | 'complaint' | 'unsubscribe';
  bounce_kind: string | null;
  at: Date;
  expires_at: Date | null;
  cleared_at: Date | null;
}

function suppressionOut(row: Pick<SuppressionRow, 'id' | 'address' | 'scope' | 'reason' | 'bounce_kind' | 'at' | 'expires_at' | 'cleared_at'>, now: number, own: boolean): z.input<typeof Suppression> {
  return {
    id: row.id,
    address: row.address,
    scope: row.scope,
    reason: row.reason,
    bounceKind: row.bounce_kind as never,
    at: row.at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
    expired: row.expires_at !== null && row.expires_at.getTime() <= now,
    clearable: own && row.scope === 'sending-business' && row.reason === 'bounce' && row.cleared_at === null,
    clearedAt: row.cleared_at?.toISOString() ?? null,
  };
}

export function suppressionTools(deps: EmailDeps): AnyTool[] {
  const list = recordTool({
    name: 'email-suppressions.list',
    title: 'List suppressed addresses',
    description:
      "Lists the addresses email does not go to: this business's bounces, complaints and unsubscribes, and addresses whose mailbox does not exist (for every Sub-account, for 12 months). Filter by address or by a Contact's addresses; filtered, it shows expired ones too (marked expired), and unfiltered only with includeExpired.",
    input: z.object({ address: z.string().optional(), contactId: Id.optional(), includeExpired: queryBoolean().optional(), ...PageInput }),
    output: page('suppressions', Suppression),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{ address: 'ada@example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      let addresses: string[] | null = input.address === undefined ? null : [addressKey(input.address)];
      if (input.contactId !== undefined) {
        const contact = await contactOf(context, input.contactId);
        if (!contact) throw notFound();
        const theirs = [...new Set([contact.email, ...contact.emails.map((e) => e.value)].filter((v): v is string => typeof v === 'string').map(addressKey))];
        addresses = addresses === null ? theirs : addresses.filter((a) => theirs.includes(a));
      }
      const own = await rows<SuppressionRow>(
        db,
        `SELECT * FROM email_suppressions WHERE sub_account_id = $1 AND account_id = $2 AND ($3::text[] IS NULL OR address = ANY ($3)) ORDER BY at DESC, id`,
        [place.subAccountId, place.accountId, addresses],
      );
      const out = own.map((row) => suppressionOut(row, now, true));
      if (addresses !== null && addresses.length > 0) {
        const platform = await rows<{ id: string; address: string; bounce_kind: string | null; at: Date; expires_at: Date | null }>(db, 'SELECT * FROM email_platform_suppressions($1::text[])', [addresses]);
        for (const p of platform) {
          if (out.some((o) => o.id === p.id)) continue;
          out.push(suppressionOut({ ...p, scope: 'platform', reason: 'bounce', cleared_at: null }, now, false));
        }
      }
      const withExpired = input.includeExpired ?? addresses !== null;
      const shown = out.filter((s) => withExpired || !s.expired).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      const limit = input.limit ?? 50;
      const offset = offsetOf(input.cursor);
      return { suppressions: shown.slice(offset, offset + limit), cursor: shown.length > offset + limit ? String(offset + limit) : null };
    },
  });

  const clear = recordTool({
    name: 'email-suppressions.clear',
    title: 'Lift a suppression',
    description: "Lifts one of this business's bounce suppressions, so email goes to the address again. A complaint or an unsubscribe is never cleared here (only the person subscribes again), and a mailbox that does not exist is suppressed for every business.",
    input: z.object({ id: Id }),
    output: Suppression,
    tables: ['email_suppressions'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = (await loadRow(db, place, SUPPRESSION, input.id, { lock: true })) as SuppressionRow | undefined;
      if (!before) throw notFound();
      if (before.reason === 'complaint') throw invalid('id', 'A spam complaint cannot be cleared: the person said they do not want this email.');
      if (before.reason !== 'bounce') throw invalid('id', 'An unsubscribe cannot be cleared here: only the person can subscribe again, from the preferences page in an email, confirmed from their own address.');
      if (before.scope !== 'sending-business') throw invalid('id', 'This suppression is of another scope: the mailbox does not exist, which holds for every business, so it cannot be cleared here.');
      if (before.cleared_at !== null) return kept(context, suppressionOut(before, deps.now(), true));
      await db.query('UPDATE email_suppressions SET cleared_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        before.id,
        new Date(deps.now()),
      ]);
      const after = (await loadRow(db, place, SUPPRESSION, before.id)) as SuppressionRow | undefined;
      if (!after) throw new Error('the suppression went missing');
      logChange(context, SUPPRESSION, before, after);
      return suppressionOut(after, deps.now(), true);
    },
  });

  const check = recordTool({
    name: 'email-suppressions.check',
    title: 'Check addresses against suppressions',
    description:
      "The platform's own Account-level sends only (account-emails.send): which of these addresses email must not go to, by the platform's suppressions (a mailbox that does not exist, for every Sub-account). Says only which are suppressed.",
    input: z.object({ addresses: z.array(z.string().trim().min(1).max(320)).min(1).max(100) }),
    output: z.object({ suppressed: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    scope: 'account',
    principals: ['system'],
    permission: { module: 'email', action: 'view' },
    examples: [{ addresses: ['ada@example.com'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const keys = [...new Set(input.addresses.map(addressKey))];
      const now = deps.now();
      const hit = new Set<string>();
      for (const p of await rows<{ address: string; expires_at: Date | null }>(db, 'SELECT address, expires_at FROM email_platform_suppressions($1::text[])', [keys])) {
        if (p.expires_at === null || p.expires_at.getTime() > now) hit.add(p.address);
      }
      return { suppressed: input.addresses.filter((a) => hit.has(addressKey(a))) };
    },
  });

  return [list, clear, check];
}

export const LIMITS = { bounceRate: 0.05, complaintRate: 0.001 };
const WEEK = 7 * 86_400_000;

async function healthOf(db: ClientBase, place: Place, now: number) {
  const domains = await rows<Row & { domain: string; marketing_paused_at: Date | null; paused_reason: string | null }>(
    db,
    'SELECT * FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id',
    [place.subAccountId, place.accountId],
  );
  const out: z.input<typeof DomainHealth>[] = [];
  for (const d of domains) {
    const counts = await one<{ sent: string; delivered: string; bounced: string; complained: string }>(
      db,
      `SELECT count(*) FILTER (WHERE m.status IN ('sent', 'delivered', 'bounced', 'complained')) AS sent,
              count(*) FILTER (WHERE m.status = 'delivered' OR m.delivered_at IS NOT NULL) AS delivered,
              count(*) FILTER (WHERE m.status = 'bounced' AND coalesce(m.bounce->>'kind', '') <> 'temporary') AS bounced,
              count(*) FILTER (WHERE m.status = 'complained') AS complained
       FROM email_messages m
       WHERE m.sub_account_id = $1 AND m.account_id = $2 AND NOT m.test AND m.via = 'ours' AND m.created_at >= $4
         AND m.from_address IN (SELECT address FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3)`,
      [place.subAccountId, place.accountId, d.id, new Date(now - WEEK)],
    );
    const sent = Number(counts?.sent ?? 0);
    const rate = (n: unknown) => (sent === 0 ? 0 : Math.min(1, Number(n ?? 0) / sent));
    out.push({
      domainId: d.id,
      domain: d.domain,
      sent,
      deliveryRate: rate(counts?.delivered),
      bounceRate: rate(counts?.bounced),
      complaintRate: rate(counts?.complained),
      limits: LIMITS,
      marketing: d.marketing_paused_at === null ? 'active' : 'paused',
      pausedReason: d.paused_reason,
    });
  }
  return out;
}

export function healthTools(deps: EmailDeps): AnyTool[] {
  const get = recordTool({
    name: 'email-health.get',
    title: 'Read sending health',
    description: "Reads each sending domain's last 7 days: emails sent, delivery, bounce and complaint rates against their limits, and whether its marketing email is paused. Tests are not counted.",
    input: z.object({}),
    output: z.object({ domains: z.array(DomainHealth), pool: z.enum(['new', 'established']) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'email', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      const domains = await healthOf(db, place, now);
      const oldest = await one<{ at: Date | null }>(db, 'SELECT min(verified_at) AS at FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
      ]);
      const established = oldest?.at !== null && oldest?.at !== undefined && now - oldest.at.getTime() > 30 * 86_400_000 && domains.reduce((n, d) => n + d.sent, 0) >= 1000;
      return { domains, pool: established ? ('established' as const) : ('new' as const) };
    },
  });

  const resume = recordTool({
    name: 'email-health.resume',
    title: 'Resume marketing email',
    description: "Resumes marketing email that sending health paused, for one domain or all. Refused while a rate is still over its limit, naming the rate.",
    input: z.object({ domainId: Id.optional() }),
    output: z.object({ domains: z.array(DomainHealth) }),
    tables: ['email_domains'],
    actionClass: 'reversible',
    permission: { module: 'email', action: 'manage-settings' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      const health = await healthOf(db, place, now);
      const paused = health.filter((d) => d.marketing === 'paused' && (input.domainId === undefined || d.domainId === input.domainId));
      if (input.domainId !== undefined && !health.some((d) => d.domainId === input.domainId)) throw notFound();
      if (paused.length === 0) return kept(context, { domains: health });
      for (const d of paused) {
        if (d.complaintRate > LIMITS.complaintRate) throw invalid('domainId', `${d.domain}'s complaint rate is ${(d.complaintRate * 100).toFixed(2)}%, still over its limit of ${LIMITS.complaintRate * 100}%.`);
        if (d.bounceRate > LIMITS.bounceRate) throw invalid('domainId', `${d.domain}'s bounce rate is ${(d.bounceRate * 100).toFixed(2)}%, still over its limit of ${LIMITS.bounceRate * 100}%.`);
      }
      for (const d of paused) {
        if (d.domainId === null) continue;
        const before = await loadRow(db, place, DOMAIN, d.domainId, { lock: true });
        if (!before) continue;
        await db.query('UPDATE email_domains SET marketing_paused_at = NULL, paused_reason = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          d.domainId,
        ]);
        const after = await loadRow(db, place, DOMAIN, d.domainId);
        if (after) logChange(context, DOMAIN, before, after);
        marketingResumed(context, d.domainId);
        await reportSenderResumed(db, { channel: 'email', senderId: d.domainId });
      }
      return { domains: await healthOf(db, place, now) };
    },
  });

  return [get, resume];
}
