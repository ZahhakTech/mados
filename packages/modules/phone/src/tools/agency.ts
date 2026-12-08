// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, actingUser, kept, toCsv, userAccess } from '@mados/record-core';
import { DUE_EVENTS, scheduleEvent, takeDue, DueEvent } from '@mados/engine';
import { EventJobInput, ToolError, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { DEFAULT_SETTINGS } from '../calls.ts';
import { MODULE, PHONE_VIEW, SETTINGS, accountWhere, dbOf, invalid, phoneTool, subAccountsRead, type Deps } from '../common.ts';
import { Id } from '../schemas.ts';
import { byKey, insert, same, save, type Where } from '../store.ts';

export const CLIENT_CREATED = 'clients.created';
const SETTINGS_UPDATE = 'phone-settings.update';
const NUMBER_UPDATE = 'phone-numbers.update';
const REBILLING_LIST = 'rebilling.list';
const TEXTING_STATS = 'conversations.texting-stats.list';
const OPT_OUT_STATS = 'consent.text-opt-outs.list';
const ACCOUNT_SEND = 'account-emails.send';

export const CLIENT_DEFAULTS = 'client-defaults';
export const WARNINGS = 'warning-settings';
const WARNING_STATE = 'warning-state';
const ACCOUNT_KEY = 'account';

export const WARNINGS_CHECK = 'phone.warnings.check';
const WARNINGS_EVENT = 'phone.warnings-due';
const warningsKey = (accountId: string) => `phone.warnings:${accountId}`;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const PERIOD_DAYS = 30;
export const MIN_TEXTS = 50;
export const MAX_RECIPIENTS = 5;

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "The Account's own phone settings for its Sub-accounts, not a Sub-account's setup." } as const;

const Percent = z.number().min(0).max(100);
const Levels = z.object({ warning: Percent, restriction: Percent });
type Level = 'none' | 'warning' | 'restriction';
const Metric = z.enum(['errorRate', 'optOutRate']);
type Metric = z.output<typeof Metric>;

const WarningSettings = z.object({
  errorRate: Levels,
  optOutRate: Levels,
  recipients: z.array(z.email()),
  requesterId: Id.nullable(),
});
type WarningSettings = z.output<typeof WarningSettings>;
export const DEFAULT_WARNINGS: WarningSettings = { errorRate: { warning: 5, restriction: 10 }, optOutRate: { warning: 1, restriction: 3 }, recipients: [], requesterId: null };

const ClientDefaults = z.object({
  automaticLookups: z.boolean(),
});
type ClientDefaults = z.output<typeof ClientDefaults>;
const PLATFORM_DEFAULTS: ClientDefaults = { automaticLookups: DEFAULT_SETTINGS.automaticLookups };

const A2pStatus = z.enum(['none', 'draft', 'pending', 'approved', 'rejected']);
type A2pStatus = z.output<typeof A2pStatus>;
const Recording = z.enum(['all', 'some', 'none']);

const IssueKind = z.enum(['a2p-rejected', 'a2p-not-approved', 'toll-free-rejected', 'emergency-address-rejected', 'port-rejected', 'high-error-rate', 'high-opt-out-rate']);
const Issue = z.object({
  kind: IssueKind,
  level: z.enum(['attention', 'warning', 'restriction']),
  detail: z.string(),
  fixUrl: z.string(),
});
type Issue = z.output<typeof Issue>;

const Texts = z.object({
  sent: z.number().int().nonnegative(),
  delivered: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  deliveryRate: z.number().nullable(),
  errorRate: z.number().nullable(),
  optOuts: z.number().int().nonnegative(),
  optOutRate: z.number().nullable(),
});
type Texts = z.output<typeof Texts>;

const Calls = z.object({
  ended: z.number().int().nonnegative(),
  answered: z.number().int().nonnegative(),
  completionRate: z.number().nullable(),
});

const ClientRow = z.object({
  subAccount: z.object({ id: Id, name: z.string() }),
  activeNumbers: z.number().int().nonnegative(),
  a2p: A2pStatus,
  lookups: z.boolean(),
  recording: Recording.nullable(),
  rebilling: z.object({ texts: z.boolean(), calls: z.boolean(), numbers: z.boolean() }).nullable(),
  texts: Texts.nullable(),
  calls: Calls,
  portsInProgress: z.number().int().nonnegative(),
  issues: z.array(Issue),
});
type ClientRow = z.output<typeof ClientRow>;

const Filters = z.object({
  q: z.string().trim().max(200).optional(),
  a2p: A2pStatus.optional(),
  lookups: queryBoolean().optional(),
  recording: Recording.optional(),
  issues: queryBoolean().optional(),
});
type Filters = z.output<typeof Filters>;

const pct = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);

interface PhoneFacts {
  activeNumbers: number;
  recording: number;
  usLocal: number;
  tollFreeRejected: number;
  emergencyRejected: number;
  ports: number;
  portsRejected: number;
  lookupsOff: boolean;
  brands: string[];
  campaigns: string[];
  ended: number;
  answered: number;
}

const NO_FACTS: PhoneFacts = { activeNumbers: 0, recording: 0, usLocal: 0, tollFreeRejected: 0, emergencyRejected: 0, ports: 0, portsRejected: 0, lookupsOff: false, brands: [], campaigns: [], ended: 0, answered: 0 };

async function phoneFacts(db: ClientBase, accountId: string, ids: readonly string[], since: string): Promise<Map<string, PhoneFacts>> {
  const out = new Map<string, PhoneFacts>();
  if (ids.length === 0) return out;
  const { rows } = await db.query<{
    id: string;
    numbers: number;
    recording: number;
    us_local: number;
    toll_free_rejected: number;
    emergency_rejected: number;
    ports: number;
    ports_rejected: number;
    lookups_off: boolean | null;
    brands: string[];
    campaigns: string[];
  }>(
    `SELECT sub_account_id::text AS id,
            count(*) FILTER (WHERE kind = 'number' AND data ->> 'status' = 'active')::int AS numbers,
            count(*) FILTER (WHERE kind = 'number' AND data ->> 'status' = 'active' AND data -> 'recording' ->> 'record' = 'true')::int AS recording,
            count(*) FILTER (WHERE kind = 'number' AND data ->> 'status' = 'active' AND data ->> 'country' = 'US' AND data ->> 'type' = 'local' AND data ->> 'source' <> 'own-provider')::int AS us_local,
            count(*) FILTER (WHERE kind = 'number' AND data ->> 'status' = 'active' AND data -> 'tollFree' ->> 'status' = 'rejected')::int AS toll_free_rejected,
            count(*) FILTER (WHERE kind = 'number' AND data ->> 'status' = 'active' AND data -> 'emergencyAddress' ->> 'status' = 'rejected')::int AS emergency_rejected,
            count(*) FILTER (WHERE kind = 'port' AND data ->> 'status' IN ('submitted', 'in-progress'))::int AS ports,
            count(*) FILTER (WHERE kind = 'port' AND data ->> 'status' = 'rejected' AND data ->> 'submittedAt' >= $3)::int AS ports_rejected,
            bool_or(kind = 'settings' AND key = 'settings' AND data ->> 'automaticLookups' = 'false') AS lookups_off,
            coalesce(array_agg(data ->> 'status') FILTER (WHERE kind = 'brand'), '{}') AS brands,
            -- A campaign of a suspended or deleted brand sends nothing: counted as suspended, whatever it says.
            coalesce(array_agg(CASE WHEN EXISTS (
                SELECT 1 FROM phone.objects b
                 WHERE b.account_id = o.account_id AND b.sub_account_id = o.sub_account_id AND b.kind = 'brand' AND b.deleted_at IS NULL
                   AND b.id::text = o.data ->> 'brandId' AND b.data ->> 'status' IN ('suspended', 'deleted')
              ) THEN 'suspended' ELSE o.data ->> 'status' END) FILTER (WHERE o.kind = 'campaign'), '{}') AS campaigns
       FROM phone.objects o
      WHERE account_id = $1 AND sub_account_id = ANY ($2::uuid[]) AND deleted_at IS NULL
        AND kind IN ('number', 'port', 'settings', 'brand', 'campaign')
        -- A WhatsApp account's number takes its calls only: no number of the Sub-account's to count.
        AND (kind <> 'number' OR coalesce(data ->> 'channel', '') <> 'whatsapp')
      GROUP BY sub_account_id`,
    [accountId, ids, since],
  );
  for (const r of rows) {
    out.set(r.id, {
      ...NO_FACTS,
      activeNumbers: r.numbers,
      recording: r.recording,
      usLocal: r.us_local,
      tollFreeRejected: r.toll_free_rejected,
      emergencyRejected: r.emergency_rejected,
      ports: r.ports,
      portsRejected: r.ports_rejected,
      lookupsOff: r.lookups_off === true,
      brands: r.brands,
      campaigns: r.campaigns,
    });
  }
  const calls = await db.query<{ id: string; ended: number; answered: number }>(
    `SELECT sub_account_id::text AS id, count(*)::int AS ended, count(*) FILTER (WHERE data ->> 'answeredAt' IS NOT NULL)::int AS answered
       FROM phone.objects
      WHERE account_id = $1 AND sub_account_id = ANY ($2::uuid[]) AND kind = 'call' AND deleted_at IS NULL AND data ->> 'startedAt' >= $3
        AND data ->> 'status' NOT IN ('blocked', 'queued', 'ringing', 'in-progress')
        AND coalesce(data ->> 'logged', 'false') <> 'true' AND coalesce(data ->> 'emergency', 'false') <> 'true'
      GROUP BY sub_account_id`,
    [accountId, ids, since],
  );
  for (const r of calls.rows) out.set(r.id, { ...(out.get(r.id) ?? NO_FACTS), ended: r.ended, answered: r.answered });
  return out;
}

function a2pOf(brands: readonly string[], campaigns: readonly string[]): A2pStatus {
  const all = [...brands.filter((b) => b !== 'deleted' && b !== 'deleting'), ...campaigns];
  if (campaigns.includes('approved')) return 'approved';
  if (all.includes('rejected') || all.includes('suspended') || campaigns.includes('expired')) return 'rejected';
  if (all.includes('pending') || all.includes('in-review') || all.includes('awaiting-code')) return 'pending';
  if (all.length > 0) return 'draft';
  return 'none';
}

async function textFigures(context: ToolContext, ids: readonly string[]): Promise<Map<string, Texts> | null> {
  if (ids.length === 0) return new Map();
  const sent = await context.tools.call(TEXTING_STATS, { subAccountIds: ids, days: PERIOD_DAYS });
  if (!sent.ok) {
    if (sent.error.code === 'unknown_tool') return null;
    throw new ToolError(sent.error);
  }
  const optedOut = await context.tools.call(OPT_OUT_STATS, { subAccountIds: ids, days: PERIOD_DAYS });
  if (!optedOut.ok && optedOut.error.code !== 'unknown_tool') throw new ToolError(optedOut.error);
  const optOuts = new Map(optedOut.ok ? (optedOut.data as { subAccounts: { subAccountId: string; optOuts: number }[] }).subAccounts.map((s) => [s.subAccountId, s.optOuts]) : []);
  const counted = new Map((sent.data as { subAccounts: { subAccountId: string; sent: number; delivered: number; failed: number }[] }).subAccounts.map((s) => [s.subAccountId, s]));
  const out = new Map<string, Texts>();
  for (const id of ids) {
    const c = counted.get(id) ?? { sent: 0, delivered: 0, failed: 0 };
    const o = optOuts.get(id) ?? 0;
    const judged = c.sent >= MIN_TEXTS;
    out.set(id, {
      sent: c.sent,
      delivered: c.delivered,
      failed: c.failed,
      deliveryRate: pct(c.delivered, c.sent),
      errorRate: judged ? pct(c.failed, c.sent) : null,
      optOuts: o,
      optOutRate: judged ? pct(o, c.sent) : null,
    });
  }
  return out;
}

function levelOf(rate: number | null, levels: { warning: number; restriction: number }): Level {
  if (rate === null) return 'none';
  if (rate >= levels.restriction) return 'restriction';
  if (rate >= levels.warning) return 'warning';
  return 'none';
}

const METRIC_WORDS: Readonly<Record<Metric, string>> = { errorRate: 'texts failing', optOutRate: 'people opting out of texts' };

function issuesOf(id: string, f: PhoneFacts, a2p: A2pStatus, texts: Texts | null, warnings: WarningSettings): Issue[] {
  const page = (path: string) => `/s/${id}/settings/${path}`;
  const out: Issue[] = [];
  if (a2p === 'rejected') {
    out.push({ kind: 'a2p-rejected', level: 'attention', detail: 'An A2P brand or campaign was rejected by the carrier, so texts to US numbers from its local numbers stop before the carrier. Correct it and submit it again.', fixUrl: page('phone-registration') });
  } else if (f.usLocal > 0 && a2p !== 'approved') {
    out.push({ kind: 'a2p-not-approved', level: 'attention', detail: 'It has US local numbers but no approved A2P campaign, so its texts to US numbers stop before the carrier.', fixUrl: page('phone-registration') });
  }
  if (f.tollFreeRejected > 0) out.push({ kind: 'toll-free-rejected', level: 'attention', detail: `The carrier rejected the toll-free verification of ${f.tollFreeRejected === 1 ? 'a number' : `${f.tollFreeRejected} numbers`}, so its texts to US numbers stop.`, fixUrl: page('phone-registration') });
  if (f.emergencyRejected > 0) out.push({ kind: 'emergency-address-rejected', level: 'attention', detail: `The carrier rejected the emergency address of ${f.emergencyRejected === 1 ? 'a number' : `${f.emergencyRejected} numbers`}.`, fixUrl: page('phone-numbers') });
  if (f.portsRejected > 0) out.push({ kind: 'port-rejected', level: 'attention', detail: `The carrier rejected ${f.portsRejected === 1 ? 'a request' : `${f.portsRejected} requests`} to bring numbers in, in the last ${PERIOD_DAYS} days.`, fixUrl: page('phone-numbers') });
  if (texts !== null) {
    for (const [metric, kind] of [['errorRate', 'high-error-rate'], ['optOutRate', 'high-opt-out-rate']] as const) {
      const level = levelOf(texts[metric], warnings[metric]);
      if (level === 'none') continue;
      out.push({ kind, level, detail: `${texts[metric] ?? 0}% ${METRIC_WORDS[metric]} in the last ${PERIOD_DAYS} days, at or above your ${level} level of ${warnings[metric][level]}%.`, fixUrl: page('phone-numbers') });
    }
  }
  return out;
}

async function warningsOf(db: ClientBase, where: Where): Promise<WarningSettings> {
  const found = await byKey<WarningSettings>(db, where, WARNINGS, ACCOUNT_KEY);
  return found ? { ...DEFAULT_WARNINGS, ...found.data } : DEFAULT_WARNINGS;
}

async function clientRows(context: ToolContext, deps: Deps): Promise<ClientRow[]> {
  const db = dbOf(context);
  const names = await subAccountsRead(context);
  const ids = [...names.keys()];
  const since = new Date(deps.now() - PERIOD_DAYS * DAY_MS).toISOString();
  const facts = await phoneFacts(db, context.tenant.accountId, ids, since);
  const texts = await textFigures(context, ids);
  const warnings = await warningsOf(db, accountWhere(context));
  const out: ClientRow[] = [];
  for (const id of ids) {
    const f = facts.get(id) ?? NO_FACTS;
    const a2p = a2pOf(f.brands, f.campaigns);
    const t = texts?.get(id) ?? null;
    out.push({
      subAccount: { id, name: names.get(id) ?? '' },
      activeNumbers: f.activeNumbers,
      a2p,
      lookups: !f.lookupsOff,
      recording: f.activeNumbers === 0 ? null : f.recording === 0 ? 'none' : f.recording === f.activeNumbers ? 'all' : 'some',
      rebilling: null,
      texts: t,
      calls: { ended: f.ended, answered: f.answered, completionRate: pct(f.answered, f.ended) },
      portsInProgress: f.ports,
      issues: issuesOf(id, f, a2p, t, warnings),
    });
  }
  return out.sort((a, b) => a.subAccount.name.localeCompare(b.subAccount.name) || (a.subAccount.id < b.subAccount.id ? -1 : 1));
}

function filtered(rows: readonly ClientRow[], f: Filters): ClientRow[] {
  const q = f.q?.toLowerCase() ?? '';
  return rows.filter(
    (r) =>
      (q === '' || r.subAccount.name.toLowerCase().includes(q)) &&
      (f.a2p === undefined || r.a2p === f.a2p) &&
      (f.lookups === undefined || r.lookups === f.lookups) &&
      (f.recording === undefined || (r.recording ?? 'none') === f.recording) &&
      (f.issues === undefined || r.issues.length > 0 === f.issues),
  );
}

async function withRebilling(context: ToolContext, rows: ClientRow[]): Promise<ClientRow[]> {
  if (rows.length === 0) return rows;
  const wanted = new Set(rows.map((r) => r.subAccount.id));
  const found = new Map<string, { texts: boolean; calls: boolean; numbers: boolean }>();
  for (const item of ['texts', 'calls', 'numbers'] as const) {
    let cursor: string | null = null;
    do {
      const page = await context.tools.call(REBILLING_LIST, { item, limit: 200, ...(cursor === null ? {} : { cursor }) }, { key: `${item}:${cursor ?? 0}` });
      if (!page.ok) return rows;
      const data = page.data as { rows: { subAccountId: string; rebilled: boolean }[]; cursor: string | null };
      for (const r of data.rows) {
        if (!wanted.has(r.subAccountId)) continue;
        found.set(r.subAccountId, { ...(found.get(r.subAccountId) ?? { texts: false, calls: false, numbers: false }), [item]: r.rebilled });
      }
      cursor = data.cursor;
    } while (cursor !== null);
  }
  return rows.map((r) => ({ ...r, rebilling: found.get(r.subAccount.id) ?? { texts: false, calls: false, numbers: false } }));
}

interface WarningState {
  levels: Record<string, Partial<Record<Metric, Level>>>;
  owed?: Record<string, { level: Level; to: string[] }>;
}

const RANK: Readonly<Record<Level, number>> = { none: 0, warning: 1, restriction: 2 };

async function planCheck(context: ToolContext, db: ClientBase, at?: number): Promise<void> {
  await scheduleEvent(db, { key: warningsKey(context.tenant.accountId), type: WARNINGS_EVENT, data: {}, at: new Date(at ?? context.now() + HOUR_MS), now: context.now(), tool: WARNINGS_CHECK });
}

export async function afterWarningsUndo(context: ToolContext, db: ClientBase, accountId: string): Promise<void> {
  const where = { accountId, subAccountId: null };
  const found = await byKey<WarningSettings>(db, where, WARNINGS, ACCOUNT_KEY);
  if (found && found.data.recipients.length > 0) await planCheck(context, db, context.now() + 60_000);
}

const MAX_SUBJECT = 300;

function fitted(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = '';
  for (const char of text) {
    if (kept.length + char.length > max - 1) break;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
}

function warningText(name: string, metric: Metric, level: Level, texts: Texts, levels: { warning: number; restriction: number }): { subject: string; text: string } {
  const rate = texts[metric] ?? 0;
  const what = metric === 'errorRate' ? `${texts.failed} of ${texts.sent} texts failed` : `${texts.optOuts} numbers opted out across ${texts.sent} texts sent`;
  return {
    subject: fitted(`${name}: ${METRIC_WORDS[metric]} reached your ${level} level`, MAX_SUBJECT),
    text: [
      `${name} crossed the ${level} level you set for ${METRIC_WORDS[metric]}.`,
      '',
      `${what} in the last ${PERIOD_DAYS} days: ${rate}%. Your warning level is ${levels.warning}% and your restriction level ${levels.restriction}%.`,
      '',
      metric === 'errorRate'
        ? 'Carriers filter numbers whose texts keep failing. Check the numbers, the A2P registration and the lists it texts.'
        : 'Carriers watch numbers whose texts many people stop. Check who it texts, how they opted in and how often they hear from it.',
      '',
      'You are getting this because your address is on the warning emails of Settings › Phone integration. You get one email each time it crosses a level, not while it stays there.',
    ].join('\n'),
  };
}

async function defaultsWhenMade(db: ClientBase, accountId: string, subAccountId: string): Promise<ClientDefaults | null> {
  const { rows } = await db.query<{ data: Partial<ClientDefaults> | null }>(
    `SELECT e.value -> 'data' AS data
       FROM phone.objects o
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.changes, '[]'::jsonb)) e
       JOIN sub_accounts c ON c.account_id = o.account_id AND c.id = $2
      WHERE o.account_id = $1 AND o.sub_account_id IS NULL AND o.kind = $3
        AND (e.value ->> 'at')::timestamptz <= c.created_at
      ORDER BY (e.value ->> 'at')::timestamptz DESC
      LIMIT 1`,
    [accountId, subAccountId, CLIENT_DEFAULTS],
  );
  const data = rows[0]?.data;
  return data ? { ...PLATFORM_DEFAULTS, ...data } : null;
}

export function agencyPhoneTools(deps: Deps): AnyTool[] {
  const overview = phoneTool({
    name: 'phone.overview.get',
    title: "Read the Sub-accounts' phone overview",
    description: `From the Account: across the Sub-accounts you reach and may view phone in, the active numbers, the texts sent in the last ${PERIOD_DAYS} days and how many were delivered, the numbers being brought in from other carriers, and how many calls were answered; then each Sub-account with something to fix (an A2P registration rejected or missing for its US numbers, a toll-free verification, emergency address or number move the carrier rejected, texts failing or people opting out at or above your warning levels), each with the page where it is fixed.`,
    input: z.object({}),
    output: z.object({
      subAccounts: z.number().int().nonnegative(),
      activeNumbers: z.number().int().nonnegative(),
      texts: z.object({ sent: z.number().int().nonnegative(), delivered: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), deliveryRate: z.number().nullable() }).nullable(),
      portsInProgress: z.number().int().nonnegative(),
      calls: Calls,
      issues: z.array(Issue.extend({ subAccount: z.object({ id: Id, name: z.string() }) })),
    }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    includes: [TEXTING_STATS, OPT_OUT_STATS],
    examples: [{}],
    handler: async (_input, context) => {
      const rows = await clientRows(context, deps);
      const sum = (f: (r: ClientRow) => number) => rows.reduce((n, r) => n + f(r), 0);
      const known = rows.every((r) => r.texts !== null);
      const sent = sum((r) => r.texts?.sent ?? 0);
      const delivered = sum((r) => r.texts?.delivered ?? 0);
      const ended = sum((r) => r.calls.ended);
      const answered = sum((r) => r.calls.answered);
      return {
        subAccounts: rows.length,
        activeNumbers: sum((r) => r.activeNumbers),
        texts: known ? { sent, delivered, failed: sum((r) => r.texts?.failed ?? 0), deliveryRate: pct(delivered, sent) } : null,
        portsInProgress: sum((r) => r.portsInProgress),
        calls: { ended, answered, completionRate: pct(answered, ended) },
        issues: rows.flatMap((r) => r.issues.map((i) => ({ ...i, subAccount: r.subAccount }))),
      };
    },
  });

  const clientList = phoneTool({
    name: 'phone.clients.list',
    title: "List the Sub-accounts' phone setup",
    description: `From the Account: one row per Sub-account you reach and may view phone in, in name order: its active numbers, its A2P registration, whether number lookups and call recording are on, whether its texts, calls and numbers are rebilled (null unless you may view Rebilling), its texts in the last ${PERIOD_DAYS} days (sent, delivered, failed, opt-outs, and the error and opt-out rates once it sent ${MIN_TEXTS}), its calls, number moves in progress and anything to fix. Search by name (q) and filter by A2P status, lookups, recording or whether it has something to fix. At most 200 a page.`,
    input: Filters.extend({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ rows: z.array(ClientRow), count: z.number().int().nonnegative(), cursor: z.string().nullable() }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    includes: [TEXTING_STATS, OPT_OUT_STATS],
    examples: [{}, { q: 'dental' }, { a2p: 'rejected' }, { issues: true }],
    handler: async (input, context) => {
      const matching = filtered(await clientRows(context, deps), input);
      const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
      if (!Number.isInteger(offset) || offset < 0 || (input.cursor !== undefined && String(offset) !== input.cursor)) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      const limit = input.limit ?? 50;
      const page = await withRebilling(context, matching.slice(offset, offset + limit));
      return { rows: page, count: matching.length, cursor: offset + limit < matching.length ? String(offset + limit) : null };
    },
  });

  const clientExport = phoneTool({
    name: 'phone.clients.export',
    title: "Export the Sub-accounts' phone setup",
    description:
      "From the Account: phone.clients.list's rows as a CSV, every Sub-account its filters match (not one page): name, active numbers, A2P status, lookups, recording, rebilling, texts, delivery, error and opt-out rates, calls answered, number moves and what to fix. It is a bulk export, so an internal agent waits for a person's approval.",
    input: Filters,
    output: z.object({ fileName: z.string(), csv: z.string(), count: z.number().int().nonnegative() }),
    scope: 'account',
    tables: ['activity_log'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure; it cannot be taken back.' },
    sensitive: { kind: 'bulk-export' },
    permission: { module: 'phone', action: 'export' },
    includes: [TEXTING_STATS, OPT_OUT_STATS],
    examples: [{}, { issues: true }],
    handler: async (input, context) => {
      const rows = await withRebilling(context, filtered(await clientRows(context, deps), input));
      const yes = (on: boolean | undefined) => (on === undefined ? '' : on ? 'on' : 'off');
      const csv = toCsv([
        ['Sub-account', 'Active numbers', 'A2P', 'Number lookups', 'Call recording', 'Texts rebilled', 'Calls rebilled', 'Numbers rebilled', `Texts sent (${PERIOD_DAYS} days)`, 'Delivered %', 'Error rate %', 'Opt-outs', 'Opt-out rate %', 'Calls', 'Answered %', 'Number moves in progress', 'To fix'],
        ...rows.map((r) => [
          r.subAccount.name,
          r.activeNumbers,
          r.a2p,
          yes(r.lookups),
          r.recording ?? '',
          yes(r.rebilling?.texts),
          yes(r.rebilling?.calls),
          yes(r.rebilling?.numbers),
          r.texts?.sent ?? '',
          r.texts?.deliveryRate ?? '',
          r.texts?.errorRate ?? '',
          r.texts?.optOuts ?? '',
          r.texts?.optOutRate ?? '',
          r.calls.ended,
          r.calls.completionRate ?? '',
          r.portsInProgress,
          r.issues.map((i) => i.detail),
        ]),
      ]);
      context.activity.change({ recordKind: EXPORT_KIND, recordId: uuidv7(), before: null, after: { count: rows.length, ids: rows.map((r) => r.subAccount.id) }, versionBefore: null, versionAfter: 1 });
      return { fileName: `phone-sub-accounts-${new Date(context.now()).toISOString().slice(0, 10)}.csv`, csv, count: rows.length };
    },
  });

  const clientUpdate = phoneTool({
    name: 'phone.clients.update',
    title: "Switch a Sub-account's lookups or recording",
    description:
      "From the Account: switches number lookups before a first text (lookups) for one Sub-account (clientId, as phone.clients.list names it), as phone-settings.update there, and call recording (recording) on or off for every active number it has, as phone-numbers.update there, each checked by your Role in that Sub-account. One undo puts back all it changed.",
    input: z.object({ clientId: Id, lookups: z.boolean().optional(), recording: z.boolean().optional() }),
    output: z.object({ clientId: Id, lookups: z.boolean(), recordingChanged: z.number().int().nonnegative() }),
    scope: 'account',
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    calls: [SETTINGS_UPDATE, NUMBER_UPDATE],
    copy: NOT_COPIED,
    examples: [{ clientId: EXAMPLE_ID, lookups: false }, { clientId: EXAMPLE_ID, recording: true }],
    handler: async (input, context) => {
      if (input.lookups === undefined && input.recording === undefined) throw invalid('lookups', 'Say what to switch: lookups, recording or both.');
      if (!(await subAccountsRead(context)).has(input.clientId)) throw new ToolError({ code: 'not_found', message: 'No such Sub-account in your reach.' });
      const at = { subAccountId: input.clientId };
      const read = await context.tools.call('phone-settings.get', {}, { ...at, key: 'settings' });
      if (!read.ok) throw new ToolError(read.error);
      let lookups = (read.data as { automaticLookups: boolean }).automaticLookups;
      let changed = false;
      if (input.lookups !== undefined && input.lookups !== lookups) {
        const done = await context.tools.call(SETTINGS_UPDATE, { automaticLookups: input.lookups }, { ...at, key: 'lookups' });
        if (!done.ok) throw new ToolError(done.error);
        lookups = (done.data as { automaticLookups: boolean }).automaticLookups;
        changed = true;
      }
      let recordingChanged = 0;
      if (input.recording !== undefined) {
        const listed = await context.tools.call('phone-numbers.list', {}, { ...at, key: 'numbers' });
        if (!listed.ok) throw new ToolError(listed.error);
        for (const n of (listed.data as { numbers: { id: string; status: string; recording: { record: boolean } }[] }).numbers) {
          if (n.status !== 'active' || n.recording.record === input.recording) continue;
          const done = await context.tools.call(NUMBER_UPDATE, { id: n.id, recording: input.recording ? { record: true, notice: true } : { record: false } }, { ...at, key: `recording:${n.id}` });
          if (!done.ok) throw new ToolError(done.error);
          recordingChanged++;
        }
      }
      if (!changed && recordingChanged === 0) return kept(context, { clientId: input.clientId, lookups, recordingChanged });
      return { clientId: input.clientId, lookups, recordingChanged };
    },
  });

  const defaultsGet = phoneTool({
    name: 'phone.client-defaults.get',
    title: 'Read the phone settings new Sub-accounts start with',
    description: "The phone settings each new Sub-account of the Account starts with: number lookups before a first text (automaticLookups). Until the Account sets them, new Sub-accounts start with the platform's (lookups on).",
    input: z.object({}),
    output: ClientDefaults,
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => {
      const found = await byKey<ClientDefaults>(dbOf(context), accountWhere(context), CLIENT_DEFAULTS, ACCOUNT_KEY);
      return { ...PLATFORM_DEFAULTS, ...(found?.data ?? {}) };
    },
  });

  const defaultsUpdate = phoneTool({
    name: 'phone.client-defaults.update',
    title: 'Change the phone settings new Sub-accounts start with',
    description:
      "Sets the phone settings each Sub-account made from now on starts with (created, from a Snapshot, or by a Client plan sign-up): number lookups before a first text (automaticLookups). Sub-accounts made before are left as they are; switch theirs with phone.clients.update.",
    input: ClientDefaults.partial(),
    output: ClientDefaults,
    scope: 'account',
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: NOT_COPIED,
    examples: [{ automaticLookups: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const where = accountWhere(context);
      const found = await byKey<ClientDefaults>(db, where, CLIENT_DEFAULTS, ACCOUNT_KEY, { lock: true });
      const current = { ...PLATFORM_DEFAULTS, ...(found?.data ?? {}) };
      const next: ClientDefaults = { ...current, ...(input.automaticLookups === undefined ? {} : { automaticLookups: input.automaticLookups }) };
      if (found ? same(next, found.data) : same(next, PLATFORM_DEFAULTS)) return kept(context, next);
      if (found) await save(context, db, found, next);
      else await insert(context, db, where, CLIENT_DEFAULTS, next, { key: ACCOUNT_KEY });
      return next;
    },
  });

  const defaultsApply = phoneTool({
    name: 'phone.client-defaults.apply',
    title: 'Give a new Sub-account its phone settings',
    description:
      "For the platform's event relay only, once a Sub-account is made: gives it the phone settings the Account chose for new Sub-accounts (phone.client-defaults.update) as they stood when it was made, however late this runs; a change made after it was made leaves it alone. Once per Sub-account.",
    input: EventJobInput,
    output: z.object({ applied: z.boolean() }),
    tables: ['phone.objects'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: SETTINGS,
    onEvents: [CLIENT_CREATED],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: CLIENT_CREATED, recordKind: 'client', recordId: EXAMPLE_ID }],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const subAccountId = context.tenant.subAccountId;
      if (subAccountId === null) return kept(context, { applied: false });
      const chosen = await defaultsWhenMade(db, context.tenant.accountId, subAccountId);
      if (chosen === null) return kept(context, { applied: false });
      const where = { accountId: context.tenant.accountId, subAccountId };
      const found = await byKey<typeof DEFAULT_SETTINGS>(db, where, 'settings', 'settings', { lock: true });
      if (found) {
        if ({ ...DEFAULT_SETTINGS, ...found.data }.automaticLookups === chosen.automaticLookups) return kept(context, { applied: false });
        await save(context, db, found, { ...found.data, automaticLookups: chosen.automaticLookups });
        return { applied: true };
      }
      const next = { ...DEFAULT_SETTINGS, automaticLookups: chosen.automaticLookups };
      if (same(next, DEFAULT_SETTINGS)) return kept(context, { applied: false });
      await insert(context, db, where, 'settings', next, { key: 'settings' });
      return { applied: true };
    },
  });

  const warningsGet = phoneTool({
    name: 'phone.warnings.get',
    title: 'Read the phone warning emails',
    description: `The Account's warning emails about its Sub-accounts' texts: the error rate (texts failing) and opt-out rate (numbers withdrawing per 100 texts) at which a Sub-account reaches the warning and the restriction level, over the last ${PERIOD_DAYS} days once it sent ${MIN_TEXTS} texts, and the addresses emailed (at most ${MAX_RECIPIENTS}) each time one crosses a level.`,
    input: z.object({}),
    output: WarningSettings,
    scope: 'account',
    tables: [],
    actionClass: 'read',
    permission: PHONE_VIEW,
    examples: [{}],
    handler: async (_input, context) => warningsOf(dbOf(context), accountWhere(context)),
  });

  const warningsUpdate = phoneTool({
    name: 'phone.warnings.update',
    title: 'Change the phone warning emails',
    description: `Sets the error rate and opt-out rate (percent, the warning level below the restriction level) at which the Account is emailed about a Sub-account's texts, and the addresses emailed (at most ${MAX_RECIPIENTS}; none sends nothing). Whoever saves them last decides what the emails cover, so once you save they cover the Sub-accounts you may view phone in, checked every hour: one email when a Sub-account crosses a level, none while it stays there, and another if it drops below and crosses again. Nothing is blocked: they only warn.`,
    input: z.object({ errorRate: Levels.optional(), optOutRate: Levels.optional(), recipients: z.array(z.string().trim()).max(MAX_RECIPIENTS * 4).optional() }),
    output: WarningSettings,
    scope: 'account',
    tables: ['phone.objects'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: NOT_COPIED,
    examples: [{ errorRate: { warning: 5, restriction: 10 } }, { recipients: ['owner@example.com'] }, { recipients: [] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const where = accountWhere(context);
      const found = await byKey<WarningSettings>(db, where, WARNINGS, ACCOUNT_KEY, { lock: true });
      const current = { ...DEFAULT_WARNINGS, ...(found?.data ?? {}) };
      const next: WarningSettings = { ...current };
      for (const metric of Metric.options) {
        const levels = input[metric];
        if (levels === undefined) continue;
        if (levels.warning <= 0) throw invalid(`${metric}.warning`, 'The warning level is a percent above 0.');
        if (levels.warning >= levels.restriction) throw invalid(`${metric}.restriction`, 'The restriction level is above the warning level.');
        next[metric] = levels;
      }
      if (input.recipients !== undefined) {
        const recipients: string[] = [];
        input.recipients.forEach((address, i) => {
          const parsed = z.email().safeParse(address);
          if (!parsed.success) throw invalid(`recipients.${i}`, `${address} is not an email address.`);
          const lower = parsed.data.toLowerCase();
          if (!recipients.includes(lower)) recipients.push(lower);
        });
        if (recipients.length > MAX_RECIPIENTS) throw invalid('recipients', `At most ${MAX_RECIPIENTS} addresses are emailed; remove ${recipients.length - MAX_RECIPIENTS}.`);
        next.recipients = recipients;
      }
      const me = actingUser(context.tenant);
      if (next.recipients.length > 0) {
        if (me !== null) next.requesterId = me;
        else {
          const chooserGone =
            current.requesterId === null ||
            (await db.query('SELECT 1 FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [where.accountId, current.requesterId])).rows.length === 0;
          if (chooserGone || !same(next.recipients, current.recipients)) throw invalid('recipients', 'A person chooses who is emailed: the emails cover the Sub-accounts they may view phone in.');
        }
      }
      if (found ? same(next, found.data) : same(next, DEFAULT_WARNINGS)) return kept(context, next);
      if (found) await save(context, db, found, next);
      else await insert(context, db, where, WARNINGS, next, { key: ACCOUNT_KEY });
      if (next.recipients.length > 0) await planCheck(context, db, context.now() + 60_000);
      return next;
    },
  });

  const warningsCheck = phoneTool({
    name: WARNINGS_CHECK,
    title: 'Check the phone warning levels',
    description: `For the platform's timers only, every hour while the Account keeps warning emails: works out each Sub-account's error rate and opt-out rate over the last ${PERIOD_DAYS} days, among those whoever chose the recipients may view phone in, and emails each address once when a Sub-account crosses a level upwards. One that stays above sends nothing more; one that drops below is emailed again only when it crosses again.`,
    input: DueEvent,
    output: z.object({ checked: z.number().int().nonnegative(), emailed: z.number().int().nonnegative() }),
    scope: 'account',
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be called back.' },
    principals: ['system'],
    permission: PHONE_VIEW,
    includes: [ACCOUNT_SEND],
    platformCalls: [TEXTING_STATS, OPT_OUT_STATS],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: WARNINGS_EVENT, recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2026-11-20T09:00:00.000Z' }],
    handler: async (input, context) => {
      const none = { checked: 0, emailed: 0 };
      const first = dbOf(context);
      if (context.tenant.subAccountId !== null || !(await takeDue(first, input.eventId))) return kept(context, none);
      const where = accountWhere(context);
      const found = await byKey<WarningSettings>(first, where, WARNINGS, ACCOUNT_KEY);
      const settings = found ? { ...DEFAULT_WARNINGS, ...found.data } : null;
      if (settings === null || settings.recipients.length === 0) return kept(context, none);
      await planCheck(context, first);
      const requesterId = settings.requesterId;
      if (requesterId === null) return kept(context, none);
      let seen: { id: string; name: string }[];
      try {
        seen = await context.outside(
          () =>
            deps.db.withTenantClient({ accountId: context.tenant.accountId, subAccountId: null, principal: { ...DUE_EVENTS, onBehalfOf: requesterId }, permissionVersion: 1 }, async (tx) => {
              const { rows: reached } = await tx.query<{ id: string; name: string }>('SELECT id::text, name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL ORDER BY id', [context.tenant.accountId]);
              const out: { id: string; name: string }[] = [];
              for (const s of reached) {
                const access = await userAccess(tx, { accountId: context.tenant.accountId, subAccountId: s.id }, requesterId);
                if (access !== null && access.may(MODULE, 'view')) out.push(s);
              }
              return out;
            }),
          { again: 'reads' },
        );
      } catch (error) {
        if (error instanceof Error && error.name === 'TenantAccessError') return kept(context, none);
        throw error;
      }
      const db = dbOf(context);
      const texts = await textFigures(context, seen.map((s) => s.id));
      if (texts === null) return kept(context, none);
      const stored = await byKey<WarningState>(db, where, WARNING_STATE, ACCOUNT_KEY, { lock: true });
      const levels: WarningState['levels'] = { ...(stored?.data.levels ?? {}) };
      const owed: NonNullable<WarningState['owed']> = { ...(stored?.data.owed ?? {}) };
      let emailed = 0;
      let changed = false;
      for (const s of seen) {
        const t = texts.get(s.id);
        if (t === undefined) continue;
        const was = levels[s.id] ?? {};
        const now: Partial<Record<Metric, Level>> = { ...was };
        for (const metric of Metric.options) {
          const level = levelOf(t[metric], settings[metric]);
          const before = was[metric] ?? 'none';
          const owedKey = `${s.id}:${metric}`;
          const send = async (to: readonly string[]): Promise<string[]> => {
            const words = warningText(s.name, metric, level, t, settings[metric]);
            const failed: string[] = [];
            for (const address of to) {
              const sent = await context.tools.call(ACCOUNT_SEND, { to: { email: address }, subject: words.subject, text: words.text, purpose: 'informational:warning' }, { key: `${s.id}:${metric}:${level}:${input.eventId}:${address}` });
              if (!sent.ok) failed.push(address);
              else if ((sent.data as { outcome?: unknown }).outcome === 'sent') emailed++;
            }
            return failed;
          };
          const left = owed[owedKey];
          if (left !== undefined) {
            const still = level === left.level && level === before ? left.to.filter((a) => settings.recipients.includes(a)) : [];
            const failed = still.length > 0 ? await send(still) : [];
            if (failed.length > 0) owed[owedKey] = { level, to: failed };
            else delete owed[owedKey];
            if (!same(failed, left.to)) changed = true;
          }
          if (level === before) continue;
          now[metric] = level;
          changed = true;
          if (RANK[level] <= RANK[before]) continue;
          const failed = await send(settings.recipients);
          if (failed.length > 0) owed[owedKey] = { level, to: failed };
        }
        levels[s.id] = now;
      }
      if (changed) {
        const data: WarningState = Object.keys(owed).length > 0 ? { levels, owed } : { levels };
        if (stored) await db.query('UPDATE phone.objects SET data = $3 WHERE account_id = $1 AND id = $2', [stored.accountId, stored.id, JSON.stringify(data)]);
        else await insert(context, db, where, WARNING_STATE, data, { key: ACCOUNT_KEY, log: false });
      }
      if (emailed === 0) return kept(context, { checked: seen.length, emailed });
      return { checked: seen.length, emailed };
    },
  });

  return [overview, clientList, clientExport, clientUpdate, defaultsGet, defaultsUpdate, defaultsApply, warningsGet, warningsUpdate, warningsCheck];
}

export const EXPORT_KIND = 'phone-client-export';

export async function exportLoggedAs(context: ToolContext, snapshot: unknown): Promise<unknown> {
  const ids = (snapshot as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(ids)) return snapshot;
  const asked = ids.filter((id): id is string => typeof id === 'string');
  const { rows } = await dbOf(context).query<{ id: string }>('SELECT id::text FROM sub_accounts WHERE id = ANY ($1::uuid[])', [asked]);
  const reached = new Set(rows.map((r) => r.id));
  const only = context.visibility.subAccounts;
  const shown = asked.filter((id) => reached.has(id) && (only === undefined || only.includes(id)));
  return { ...(snapshot as object), count: shown.length, ids: shown };
}
