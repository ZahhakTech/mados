// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { withOtherForms } from '@mados/shared';
import { EXAMPLE_ID, Id, actingUser, contactMergeText, contactPhoneCountry, customValuesFor, dbOf, fillMergeFields, findRecords, invalid, kept, mergeFieldsIn, notFound, one, placeOf, recordTool, seenLiveIds, unseenIds, type Place } from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, logChange, principalOf, sameStored, text, type Row } from '../objects.ts';
import { reopened } from './posts.ts';
import { ApprovalRequest, approvalRequestOf, askAgain, watchApproval } from './approval-state.ts';
import { ApprovalState, CAMPAIGN, CampaignStatus, MARKETING, liveCampaign } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own Campaigns, not configuration." } as const;
export const TEMPLATE_READ = 'email-templates.get';
export const TEMPLATE_RENDER = 'email-templates.render';
export const DOMAINS_READ = 'email-domains.list';
export const LIST_READ = 'records.smart-lists.get';
export const PREVIEW = 'records.bulk.preview';
export const CONTACT_READ = 'contacts.get';
export const SPAM_CHECK = 'email.spam-check';
export const SEND_TEST = 'email-templates.send-test';
const USER_READ = 'users.get';
export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);
const Tag = z.string().trim().min(1).max(100);

export const AudienceIn = z.object({
  smartListIds: z.array(Id).max(50).optional(),
  tags: z.array(Tag).max(50).optional(),
  contactIds: z.array(Id).max(10_000).optional(),
  exclude: z.object({ smartListIds: z.array(Id).max(50).optional(), tags: z.array(Tag).max(50).optional(), contactIds: z.array(Id).max(10_000).optional() }).optional(),
});
export type AudienceIn = z.infer<typeof AudienceIn>;

interface ListRef {
  id: string;
  name: string;
}
interface Part {
  smartLists: ListRef[];
  tags: string[];
  contactIds: string[];
}
export interface Audience extends Part {
  exclude: Part;
}
export interface AbVariant {
  subject: string | null;
  previewText: string | null;
  templateId: string | null;
  templateName: string | null;
}
export interface AbTest {
  variant: AbVariant;
  testPercent: number;
  waitHours: number;
  judgeBy: 'opens' | 'clicks';
}
export interface EmailContent {
  templateId: string;
  templateName: string;
  subject: string;
  previewText: string;
  from: string | null;
  fromName: string | null;
  replyTo: string | null;
  audience: Audience;
  purpose: string;
  abTest: AbTest | null;
  sendWindow: SendWindow | null;
  recipientTimeZone: boolean;
}
export interface SendWindow {
  days: number[];
  from: string;
  to: string;
}
export interface AbRun {
  status: 'testing' | 'decided' | 'cancelled' | 'failed';
  winner: 'a' | 'b' | null;
  decidedAt: string | null;
  decideAt: string;
  jobA: string;
  jobB: string;
  remainderJob: string | null;
  pausedAt: string | null;
}

const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time of day written HH:MM, such as 09:00.');
export const SendWindowIn = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7).describe('The weekdays it may send on: 0 Sunday to 6 Saturday; Monday to Friday is [1, 2, 3, 4, 5].'),
    from: TimeOfDay.describe('When sending may start each of those days, such as 09:00.'),
    to: TimeOfDay.describe('When sending stops each of those days, such as 17:00.'),
  })
  .refine((w) => w.from < w.to, { message: 'The window ends after it starts, on the same day.', path: ['to'] });

const PartOut = z.object({ smartLists: z.array(z.object({ id: Id, name: z.string() })), tags: z.array(z.string()), contactIds: z.array(Id) });
export const AbTestOut = z
  .object({
    variant: z.object({ subject: z.string().nullable(), previewText: z.string().nullable(), templateId: Id.nullable(), templateName: z.string().nullable() }).describe('The second version: what differs from the first (null: as the first).'),
    testPercent: z.number().int().describe('The share of the recipients the test goes to, split evenly between the two versions.'),
    waitHours: z.number().int(),
    judgeBy: z.enum(['opens', 'clicks']),
    status: z.enum(['draft', 'testing', 'decided', 'cancelled', 'failed']).describe('draft until sent; testing until the wait ends; decided once the winner went to the rest.'),
    winner: z.enum(['a', 'b']).nullable(),
    decideAt: Instant.nullable(),
    decidedAt: Instant.nullable(),
  })
  .nullable();
export const EmailCampaign = z.object({
  id: Id,
  type: z.literal('email'),
  name: z.string(),
  status: CampaignStatus,
  scheduledAt: Instant.nullable(),
  templateId: Id,
  templateName: z.string(),
  subject: z.string(),
  previewText: z.string(),
  from: z.string().nullable(),
  fromName: z.string().nullable(),
  replyTo: z.string().nullable().describe('Where replies go: an address on a verified sending domain; null: the tracked reply address, so replies come back to Conversations.'),
  audience: PartOut.extend({ exclude: PartOut }),
  purpose: z.string(),
  abTest: AbTestOut.describe('Its A/B test, or null for none.'),
  sendWindow: z.object({ days: z.array(z.number().int()), from: z.string(), to: z.string() }).nullable().describe("The weekdays (0 Sunday to 6 Saturday) and hours it sends in, in the Sub-account's time zone (each recipient's with recipientTimeZone); null: any time."),
  recipientTimeZone: z.boolean().describe("A scheduled send goes at the same local time in each recipient's time zone (the Contact's, else the Sub-account's)."),
  tags: z.array(z.string()),
  notes: z.string(),
  approval: ApprovalState,
  approvalComment: z.string().nullable(),
  contentVersion: z.number().int(),
  createdAt: Instant,
  updatedAt: Instant,
});

const emptyPart = (): Part => ({ smartLists: [], tags: [], contactIds: [] });

const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function sendWindowOf(value: unknown): SendWindow | null {
  if (value === null || typeof value !== 'object') return null;
  const w = value as Record<string, unknown>;
  const days = Array.isArray(w['days']) ? w['days'].filter((d): d is number => typeof d === 'number') : [];
  if (days.length === 0 || typeof w['from'] !== 'string' || typeof w['to'] !== 'string') return null;
  return { days, from: w['from'], to: w['to'] };
}

function abTestOf(value: unknown): AbTest | null {
  if (value === null || typeof value !== 'object') return null;
  const t = value as Record<string, unknown>;
  const v = (t['variant'] ?? {}) as Record<string, unknown>;
  return {
    variant: { subject: strOrNull(v['subject']), previewText: strOrNull(v['previewText']), templateId: strOrNull(v['templateId']), templateName: strOrNull(v['templateName']) },
    testPercent: typeof t['testPercent'] === 'number' ? t['testPercent'] : 20,
    waitHours: typeof t['waitHours'] === 'number' ? t['waitHours'] : 4,
    judgeBy: t['judgeBy'] === 'clicks' ? 'clicks' : 'opens',
  };
}

export function emailContentOf(row: Row): EmailContent {
  const c = (row['content'] ?? {}) as Partial<EmailContent>;
  const part = (p: Partial<Part> | undefined): Part => ({ smartLists: Array.isArray(p?.smartLists) ? p.smartLists : [], tags: Array.isArray(p?.tags) ? p.tags : [], contactIds: Array.isArray(p?.contactIds) ? p.contactIds : [] });
  return {
    templateId: typeof c.templateId === 'string' ? c.templateId : '',
    templateName: typeof c.templateName === 'string' ? c.templateName : '',
    subject: typeof c.subject === 'string' ? c.subject : '',
    previewText: typeof c.previewText === 'string' ? c.previewText : '',
    from: typeof c.from === 'string' ? c.from : null,
    fromName: typeof c.fromName === 'string' ? c.fromName : null,
    replyTo: typeof c.replyTo === 'string' ? c.replyTo : null,
    audience: { ...part(c.audience), exclude: part(c.audience?.exclude) },
    purpose: typeof c.purpose === 'string' ? c.purpose : 'marketing',
    abTest: abTestOf(c.abTest),
    sendWindow: sendWindowOf(c.sendWindow),
    recipientTimeZone: c.recipientTimeZone === true,
  };
}

export const chosenIn = (audience: Audience): string[] => [...audience.contactIds, ...audience.exclude.contactIds];

export function shownAudience(audience: Audience, hidden: ReadonlySet<string>): Audience {
  if (hidden.size === 0) return audience;
  const shown = (ids: readonly string[]) => ids.filter((id) => !hidden.has(id));
  return { ...audience, contactIds: shown(audience.contactIds), exclude: { ...audience.exclude, contactIds: shown(audience.exclude.contactIds) } };
}

export async function keptAudience(context: ToolContext, next: Audience, current: Audience): Promise<Audience> {
  const hidden = await unseenIds(context, placeOf(context.tenant), chosenIn(current));
  if (hidden.size === 0) return next;
  const keep = (asked: readonly string[], had: readonly string[]): string[] => {
    const wanted = new Set(asked);
    const out = had.filter((id) => hidden.has(id) || wanted.has(id));
    const there = new Set(out);
    for (const id of asked) if (!there.has(id)) out.push(id);
    return out;
  };
  return { ...next, contactIds: keep(next.contactIds, current.contactIds), exclude: { ...next.exclude, contactIds: keep(next.exclude.contactIds, current.exclude.contactIds) } };
}

export async function emailOut(context: ToolContext, row: Row, given: AbRun | null = null): Promise<z.input<typeof EmailCampaign>> {
  const c = emailContentOf(row);
  const hidden = await unseenIds(context, placeOf(context.tenant), chosenIn(c.audience));
  const run = given !== null && ((row['bulk_job_ids'] as string[] | null) ?? []).includes(given.jobA) ? given : null;
  return {
    id: row.id,
    type: 'email',
    name: text(row['name']),
    status: CampaignStatus.parse(row['status']),
    scheduledAt: isoOrNull(row['scheduled_at']),
    templateId: c.templateId,
    templateName: c.templateName,
    subject: c.subject,
    previewText: c.previewText,
    from: c.from,
    fromName: c.fromName,
    replyTo: c.replyTo,
    audience: shownAudience(c.audience, hidden),
    purpose: c.purpose,
    abTest:
      c.abTest === null
        ? null
        : { ...c.abTest, status: run?.status ?? 'draft', winner: run?.winner ?? null, decideAt: run?.decideAt ?? null, decidedAt: run?.decidedAt ?? null },
    sendWindow: c.sendWindow,
    recipientTimeZone: c.recipientTimeZone,
    tags: (row['tags'] as string[] | null) ?? [],
    notes: text(row['notes']),
    approval: ApprovalState.parse(row['approval']),
    approvalComment: (row['approval_comment'] as string | null) ?? null,
    contentVersion: Number(row['content_version']),
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

export async function abRunOf(db: ClientBase, place: Place, campaignId: string): Promise<AbRun | null> {
  const run = await one<Row>(db, 'SELECT status, winner, decide_at, decided_at, job_a, job_b, remainder_job, paused_at FROM email_ab_tests WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3', [
    place.subAccountId,
    place.accountId,
    campaignId,
  ]);
  if (!run) return null;
  return runOut(run);
}

function runOut(run: Record<string, unknown>): AbRun {
  return {
    status: String(run['status']) as AbRun['status'],
    winner: run['winner'] === 'a' || run['winner'] === 'b' ? run['winner'] : null,
    decideAt: isoOrNull(run['decide_at']) ?? new Date(0).toISOString(),
    decidedAt: isoOrNull(run['decided_at']),
    jobA: String(run['job_a']),
    jobB: String(run['job_b']),
    remainderJob: typeof run['remainder_job'] === 'string' ? run['remainder_job'] : null,
    pausedAt: isoOrNull(run['paused_at']),
  };
}

export const BULK_STATUS = 'records.bulk.status';

export const jobsOf = (row: Row): string[] => (row['bulk_job_ids'] as string[] | null) ?? [];

export function firstSendJobs(row: Row, run: AbRun | null): string[] {
  if (run === null) return jobsOf(row).slice(0, 1);
  return [run.jobA, run.jobB, ...(run.remainderJob === null ? [] : [run.remainderJob])];
}

type Status = z.infer<typeof CampaignStatus>;

export function heldTest(row: Row, run: AbRun | null): AbRun | null {
  return run !== null && jobsOf(row).includes(run.jobA) ? run : null;
}

export function statusOfSend(row: Row, given: AbRun | null, jobStatus: (jobId: string) => string | undefined): Status {
  const status = CampaignStatus.parse(row['status']);
  if (status !== 'scheduled' && status !== 'sending') return status;
  const run = heldTest(row, given);
  const first = firstSendJobs(row, run)
    .map(jobStatus)
    .filter((s): s is string => s !== undefined);
  if (first.length === 0) return status;
  if (first.includes('cancelled')) return 'cancelled';
  if (first.includes('paused') || (run?.status === 'testing' && run.pausedAt !== null)) return 'paused';
  if (first.every((s) => s === 'scheduled')) return 'scheduled';
  if (run?.status === 'testing' || !first.every((s) => s === 'finished')) return 'sending';
  return run?.status === 'failed' ? 'failed' : 'sent';
}

export async function liveEmailStatuses(context: ToolContext, db: ClientBase, place: Place, found: readonly Row[]): Promise<Map<string, Status>> {
  const out = new Map<string, Status>();
  const going = found.filter((r) => r['type'] === 'email' && ['scheduled', 'sending'].includes(String(r['status'])) && jobsOf(r).length > 0);
  if (going.length === 0) return out;
  const tests = await db.query<Record<string, unknown>>(
    'SELECT campaign_id, status, winner, decide_at, decided_at, job_a, job_b, remainder_job, paused_at FROM email_ab_tests WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = ANY ($3::uuid[])',
    [place.subAccountId, place.accountId, going.map((r) => r.id)],
  );
  const runs = new Map(tests.rows.map((t) => [String(t['campaign_id']), runOut(t)]));
  const runOf = (r: Row): AbRun | null => runs.get(r.id) ?? null;
  const statusOf = await jobStatuses(context, going.flatMap((r) => [...firstSendJobs(r, runOf(r)), ...jobsOf(r).slice(0, 1)]));
  if (statusOf === null) return out;
  for (const r of going) out.set(r.id, statusOfSend(r, runOf(r), (id) => statusOf.get(id)));
  return out;
}

export async function jobStatuses(context: ToolContext, jobIds: readonly string[]): Promise<Map<string, string> | null> {
  const ids = [...new Set(jobIds)].slice(0, 1000);
  if (ids.length === 0) return new Map();
  const got = await context.tools.call(BULK_STATUS, { ids });
  if (!got.ok) return null;
  return new Map((got.data as { jobs: { id: string; status: string; paused?: boolean }[] }).jobs.map((j) => [j.id, j.paused === true ? 'paused' : j.status]));
}

export async function read<T>(context: ToolContext, tool: string, input: Record<string, unknown>): Promise<T> {
  const got = await context.tools.call(tool, input);
  if (!got.ok) throw new ToolError(got.error);
  return got.data as T;
}

export function noHiddenFields(context: ToolContext, texts: Readonly<Record<string, string | undefined>>): void {
  const hidden = new Set([...withOtherForms(context.visibility.hiddenFields)].map((k) => k.toLowerCase().replace(/-/g, '_')));
  if (hidden.size === 0) return;
  for (const [path, value] of Object.entries(texts)) {
    if (value === undefined) continue;
    for (const field of mergeFieldsIn(value)) {
      const key = (field.split('|')[0] ?? '').trim().split('.').pop()?.toLowerCase().replace(/-/g, '_') ?? '';
      if (hidden.has(key)) throw invalid(path, `Your Role hides the field ${key}, so it cannot go in a merge field.`);
    }
  }
}

export async function senderOk(context: ToolContext, from: string, path = 'from'): Promise<void> {
  const domain = from.split('@').pop()?.toLowerCase() ?? '';
  const { domains } = await read<{ domains: { domain: string; status: string; canSend: boolean; deletedAt: string | null }[] }>(context, DOMAINS_READ, {});
  const found = domains.find((d) => d.domain.toLowerCase() === domain && d.deletedAt === null);
  if (!found) throw invalid(path, `${domain} is not one of this Sub-account's sending domains; add it and verify it first.`);
  if (found.status !== 'verified' || !found.canSend) throw invalid(path, `${domain} is not verified yet, so it cannot send; finish its DNS records first.`);
}

async function checkChosen(context: ToolContext, ids: readonly string[], path: string, had: ReadonlySet<string>): Promise<void> {
  const fresh = [...new Set(ids.filter((id) => !had.has(id)))];
  if (fresh.length === 0) return;
  const place = placeOf(context.tenant);
  const found = await findRecords(dbOf(context), place, fresh);
  const seen = new Set(await seenLiveIds(context, place, fresh.filter((id) => found.get(id)?.kind === 'contact')));
  const at = ids.findIndex((id) => !had.has(id) && !seen.has(id));
  if (at !== -1) throw invalid(`${path}.${at}`, `Not found: there is no Contact ${ids[at] ?? ''} in this Sub-account.`);
}

export async function audienceOf(context: ToolContext, input: AudienceIn, current?: Audience): Promise<Audience> {
  const had = new Set(current === undefined ? [] : chosenIn(current));
  await checkChosen(context, input.contactIds ?? [], 'audience.contactIds', had);
  await checkChosen(context, input.exclude?.contactIds ?? [], 'audience.exclude.contactIds', had);
  const lists = async (ids: readonly string[] | undefined, path: string): Promise<ListRef[]> => {
    const out: ListRef[] = [];
    for (const [i, id] of [...new Set(ids ?? [])].entries()) {
      const got = await context.tools.call(LIST_READ, { id });
      if (!got.ok) throw got.error.code === 'not_found' ? new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: `${path}.${i}`, message: 'Not found.' }] }) : new ToolError(got.error);
      out.push({ id, name: text((got.data as { name?: unknown }).name) });
    }
    return out;
  };
  return {
    smartLists: await lists(input.smartListIds, 'audience.smartListIds'),
    tags: [...new Set(input.tags ?? [])],
    contactIds: [...new Set(input.contactIds ?? [])],
    exclude: { smartLists: await lists(input.exclude?.smartListIds, 'audience.exclude.smartListIds'), tags: [...new Set(input.exclude?.tags ?? [])], contactIds: [...new Set(input.exclude?.contactIds ?? [])] },
  };
}

export async function recipientsOf(context: ToolContext, audience: Audience): Promise<string[]> {
  const ids = async (selection: Record<string, unknown>): Promise<string[]> => (await read<{ recordIds?: string[] }>(context, PREVIEW, { kind: 'contact', selection, withIds: true, allowEmpty: !('ids' in selection) })).recordIds ?? [];
  const part = async (p: Part, path: string): Promise<Set<string>> => {
    const out = new Set<string>();
    for (const list of p.smartLists) {
      const there = await context.tools.call(LIST_READ, { id: list.id });
      if (!there.ok) throw invalid(path, `The smart list "${list.name}" no longer exists; choose another audience.`);
      for (const id of await ids({ smartListId: list.id })) out.add(id);
    }
    for (const tag of p.tags) for (const id of await ids({ filter: { field: 'tags', op: 'is', value: tag } })) out.add(id);
    if (p.contactIds.length > 0) for (const id of await ids({ ids: p.contactIds })) out.add(id);
    return out;
  };
  const included = await part(audience, 'audience');
  const empty = audience.exclude.smartLists.length + audience.exclude.tags.length + audience.exclude.contactIds.length === 0;
  const excluded = empty ? new Set<string>() : await part(audience.exclude, 'audience.exclude');
  return [...included].filter((id) => !excluded.has(id)).sort();
}

export const CAMPAIGNS_USING = 'email-campaigns.usage.find';

export function emailCampaignTools(): AnyTool[] {
  const Inputs = {
    name: z.string().trim().max(200).optional(),
    subject: z.string().trim().max(998).optional().describe('The subject; the template\'s when absent. Merge fields take fallbacks: {{contact.first_name|there}}.'),
    previewText: z.string().max(500).optional(),
    from: z.email().max(320).nullable().optional().describe("A sender address on a verified domain; the Sub-account's default sender when absent."),
    fromName: z.string().trim().max(200).nullable().optional(),
    replyTo: z.email().max(320).nullable().optional().describe('Where replies go: an address on a verified sending domain; null or absent: the tracked reply address, so replies come back to Conversations.'),
    audience: AudienceIn.optional(),
    purpose: Purpose.optional().describe('marketing (the default), or a named informational category.'),
    tags: z.array(Tag).max(50).optional(),
    notes: z.string().max(10_000).optional(),
    scheduledAt: Instant.nullable().optional().describe('The time it is planned for, while it is a draft; email-campaigns.schedule sets it to go.'),
    sendWindow: SendWindowIn.nullable().optional().describe("Send only on these weekdays and hours, in the Sub-account's time zone (each recipient's with recipientTimeZone); batches due outside wait for the next opening. null: any time."),
    recipientTimeZone: z.boolean().optional().describe("A scheduled send goes at the same local time in each recipient's time zone (the Contact's, else the Sub-account's); Send now goes at once."),
  };

  const create = recordTool({
    name: 'email-campaigns.create',
    title: 'Create an email Campaign',
    description:
      "Creates a draft email Campaign from an Email template: its subject and preview text (merge fields with fallbacks), a sender and an optional reply-to on a verified domain, an audience of smart lists, tags and chosen Contacts with exclusions, and a Purpose (marketing by default). It sits on the campaign calendar. A merge field your Role hides is refused. email-campaigns.preview renders it for a Contact and counts its recipients.",
    input: z.object({ templateId: Id, ...Inputs }),
    output: EmailCampaign,
    tables: ['campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    includes: [TEMPLATE_READ, DOMAINS_READ, LIST_READ],
    copy: COPY,
    examples: [{ templateId: EXAMPLE_ID, subject: 'Spring news, {{contact.first_name|there}}', audience: { tags: ['newsletter'] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      noHiddenFields(context, { subject: input.subject, previewText: input.previewText });
      const template = await read<{ id: string; name: string; subject?: string }>(context, TEMPLATE_READ, { id: input.templateId });
      if (input.from) await senderOk(context, input.from);
      if (input.replyTo) await senderOk(context, input.replyTo, 'replyTo');
      const content: EmailContent = {
        templateId: template.id,
        templateName: text(template.name),
        subject: input.subject ?? text(template.subject),
        previewText: input.previewText ?? '',
        from: input.from ?? null,
        fromName: input.fromName ?? null,
        replyTo: input.replyTo ?? null,
        audience: input.audience === undefined ? { ...emptyPart(), exclude: emptyPart() } : await audienceOf(context, input.audience),
        purpose: input.purpose ?? 'marketing',
        abTest: null,
        sendWindow: input.sendWindow === undefined || input.sendWindow === null ? null : { ...input.sendWindow, days: [...new Set(input.sendWindow.days)].sort((a, b) => a - b) },
        recipientTimeZone: input.recipientTimeZone === true,
      };
      const row = await insertRow(db, place, CAMPAIGN, {
        id: uuidv7(),
        type: 'email',
        name: input.name ?? content.subject,
        status: 'draft',
        scheduled_at: input.scheduledAt ?? null,
        content,
        tags: [...new Set(input.tags ?? [])],
        notes: input.notes ?? '',
        created_by: principalOf(context),
      });
      logChange(context, CAMPAIGN, null, row);
      context.activity.event({ type: 'marketing.email-campaign.drafted', schemaVersion: 1, data: { campaignId: row.id } });
      return emailOut(context, row);
    },
  });

  const update = recordTool({
    name: 'email-campaigns.update',
    title: 'Change an email Campaign',
    description:
      "Changes an email Campaign that has not gone: its template, subject, preview text, sender, reply-to, audience, Purpose, send window, recipients' time zones, name, tags, notes or planned time; one sent or sending takes only a new name, tags or notes. A change to what goes out after approval asks for approval again. A merge field your Role hides is refused and nothing changes. Logged and undone.",
    input: z.object({ id: Id, templateId: Id.optional(), ...Inputs }),
    output: EmailCampaign,
    tables: ['campaigns', 'campaign_approvals'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    includes: [TEMPLATE_READ, DOMAINS_READ, LIST_READ],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, subject: 'Our spring news' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      const sent = ((before['bulk_job_ids'] as string[] | null) ?? []).length > 0;
      const going = sent || !['draft', 'scheduled', 'waiting-approval', 'failed'].includes(String(before['status']));
      const labelsOnly = Object.entries(input).every(([key, value]) => value === undefined || ['id', 'name', 'tags', 'notes'].includes(key));
      if (going && !labelsOnly) throw invalid('id', 'This Campaign was sent or set to send; only its name, tags and notes can be changed now (cancel it, then send a copy).');
      noHiddenFields(context, { subject: input.subject, previewText: input.previewText });
      const current = emailContentOf(before);
      const next: EmailContent = { ...current };
      if (input.templateId !== undefined && input.templateId !== current.templateId) {
        const template = await read<{ id: string; name: string }>(context, TEMPLATE_READ, { id: input.templateId });
        next.templateId = template.id;
        next.templateName = text(template.name);
      }
      if (input.subject !== undefined) next.subject = input.subject;
      if (input.previewText !== undefined) next.previewText = input.previewText;
      if (input.from !== undefined) {
        if (input.from !== null && input.from !== current.from) await senderOk(context, input.from);
        next.from = input.from;
      }
      if (input.fromName !== undefined) next.fromName = input.fromName;
      if (input.replyTo !== undefined) {
        if (input.replyTo !== null && input.replyTo !== current.replyTo) await senderOk(context, input.replyTo, 'replyTo');
        next.replyTo = input.replyTo;
      }
      if (input.audience !== undefined) next.audience = await keptAudience(context, await audienceOf(context, input.audience, current.audience), current.audience);
      if (input.purpose !== undefined) next.purpose = input.purpose;
      if (input.sendWindow !== undefined) next.sendWindow = input.sendWindow === null ? null : { ...input.sendWindow, days: [...new Set(input.sendWindow.days)].sort((a, b) => a - b) };
      if (input.recipientTimeZone !== undefined) next.recipientTimeZone = input.recipientTimeZone;
      const contentChanged = !sameStored(next, current);
      const values: Record<string, unknown> = going ? {} : { content: next, ...reopened(before, contentChanged) };
      if (input.name !== undefined) values['name'] = input.name;
      if (input.tags !== undefined) values['tags'] = [...new Set(input.tags)];
      if (input.notes !== undefined) values['notes'] = input.notes;
      if (input.scheduledAt !== undefined) values['scheduled_at'] = input.scheduledAt;
      const { row, changed } = await changeRow(context, db, place, CAMPAIGN, before, values);
      if (!changed) return kept(context, await emailOut(context, row));
      if (before['approval'] === 'approved' && row['approval'] === 'requested') await askAgain(context, db, place, row);
      if (row['status'] !== before['status'] || String(row['scheduled_at']) !== String(before['scheduled_at'])) await watchApproval(db, row, context.now());
      return emailOut(context, row);
    },
  });

  const get = recordTool({
    name: 'email-campaigns.get',
    title: 'Read an email Campaign',
    description:
      'One email Campaign: its template, subject, preview text, sender, audience, Purpose, status (sent once every email of its first send went) and approval, with its open approval request (who may approve it) or else the last one decided.',
    input: z.object({ id: Id }),
    output: EmailCampaign.extend({ approvalRequest: ApprovalRequest }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [BULK_STATUS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveCampaign(db, place, input.id, false, 'email');
      const out = await emailOut(context, row, await abRunOf(db, place, row.id));
      const status = (await liveEmailStatuses(context, db, place, [row])).get(row.id) ?? out.status;
      return { ...out, status, approvalRequest: await approvalRequestOf(context, db, place, row.id) };
    },
  });

  const preview = recordTool({
    name: 'email-campaigns.preview',
    title: 'Preview an email Campaign',
    description:
      "Renders an email Campaign for a Contact (its subject and preview text with their merge fields filled, fallbacks where a value is missing, and the template's body), counts the recipients its audience reaches now, and gives the spam check's findings, which never stop it. An audience naming a smart list deleted since is refused, naming it, with no count.",
    input: z.object({ id: Id, contactId: Id.optional(), device: z.enum(['desktop', 'mobile']).optional(), mode: z.enum(['light', 'dark']).optional() }),
    output: z.object({
      subject: z.string(),
      previewText: z.string(),
      html: z.string(),
      text: z.string(),
      recipients: z.number().int(),
      spam: z.object({ score: z.number(), warnings: z.array(z.object({ message: z.string() }).loose()) }).nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [TEMPLATE_RENDER, PREVIEW, LIST_READ, CONTACT_READ, SPAM_CHECK],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveCampaign(db, place, input.id, false, 'email');
      const c = emailContentOf(row);
      const recipients = (await recipientsOf(context, c.audience)).length;
      const rendered = await read<{ subject: string; html: string; text: string }>(context, TEMPLATE_RENDER, {
        id: c.templateId,
        ...(c.previewText.trim() === '' ? {} : { previewText: c.previewText }),
        ...(input.contactId === undefined ? {} : { contactId: input.contactId }),
        ...(input.device === undefined ? {} : { device: input.device }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      });
      const contact = input.contactId === undefined ? null : await contactOf(context, input.contactId);
      const used = [...mergeFieldsIn(c.subject), ...mergeFieldsIn(c.previewText)];
      const custom = await customValuesFor(context, used);
      const country = await contactPhoneCountry(db, place, used);
      const fill = (words: string) => fillMergeFields(words, (field, spot) => custom(field, spot) ?? (contact === null ? undefined : contactMergeText(contact, field, { spot, country })));
      const spam = await context.tools.call(SPAM_CHECK, { templateId: c.templateId, subject: c.subject, ...(c.from === null ? {} : { from: c.from }) });
      return {
        subject: c.subject === '' ? rendered.subject : fill(c.subject),
        previewText: fill(c.previewText),
        html: rendered.html,
        text: rendered.text,
        recipients,
        spam: spam.ok ? (spam.data as { score: number; warnings: { message: string }[] }) : null,
      };
    },
  });

  const sendTest = recordTool({
    name: 'email-campaigns.send-test',
    title: 'Send a test of an email Campaign',
    description:
      "Sends an email Campaign as a test to up to 5 addresses (your own when none are given): its template with its subject, preview text, sender, sender name and reply-to, filled as a chosen Contact would get it (contactId; fallbacks without one), marked [Test]. Tests go through Email's test path, so they never count in the Campaign's results, statistics or workflow events, and the Campaign stays as it is.",
    input: z.object({ id: Id, to: z.array(z.email().max(320)).min(1).max(5).optional(), contactId: Id.optional() }),
    output: z.object({ emails: z.array(z.object({ id: Id, to: z.string(), status: z.string() })) }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    undo: { none: 'A test email that went cannot be taken back.' },
    permission: { module: MARKETING, action: 'edit' },
    includes: [SEND_TEST, USER_READ],
    spends: { estimate: (input) => ({ amountMicros: 100 * (input.to?.length ?? 1), currency: 'USD', description: `A test email to ${input.to?.length ?? 1} address${(input.to?.length ?? 1) === 1 ? '' : 'es'}` }) },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, to: ['owner-of-harbor@harbor.example'] }],
    handler: async (input, context) => {
      const row = await liveCampaign(dbOf(context), placeOf(context.tenant), input.id, false, 'email');
      const c = emailContentOf(row);
      if (c.templateId === '') throw invalid('id', 'Choose an Email template before sending a test.');
      noHiddenFields(context, { subject: c.subject, previewText: c.previewText });
      const to = input.to ?? [await ownAddress(context)];
      const sent = await read<{ emails: { id: string; to: string[] | string; status: string }[] }>(context, SEND_TEST, {
        id: c.templateId,
        to: [...new Set(to)],
        ...(input.contactId === undefined ? {} : { contactId: input.contactId }),
        ...(c.subject.trim() === '' ? {} : { subject: c.subject }),
        ...(c.previewText.trim() === '' ? {} : { previewText: c.previewText }),
        ...(c.from === null ? {} : { from: c.from }),
        ...(c.fromName === null ? {} : { fromName: c.fromName }),
        ...(c.replyTo === null ? {} : { replyTo: c.replyTo }),
      });
      return { emails: sent.emails.map((e) => ({ id: e.id, to: Array.isArray(e.to) ? e.to.join(', ') : e.to, status: e.status })) };
    },
  });

  return [create, update, get, preview, sendTest];
}

async function ownAddress(context: ToolContext): Promise<string> {
  const me = actingUser(context.tenant);
  const got = me === null ? null : await context.tools.call(USER_READ, { id: me });
  const email = got?.ok === true ? (got.data as { email?: unknown }).email : undefined;
  if (typeof email !== 'string' || email === '') throw invalid('to', 'Name the addresses the test goes to: this caller has no email address of its own.');
  return email;
}

async function contactOf(context: ToolContext, contactId: string): Promise<Record<string, unknown>> {
  const got = await context.tools.call(CONTACT_READ, { id: contactId });
  if (!got.ok) throw got.error.code === 'not_found' ? notFound() : new ToolError(got.error);
  return got.data as Record<string, unknown>;
}
