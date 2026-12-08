// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { DueEvent, cancelEvents, scheduleEvent, scheduledBy, takeDue, type DispatchSender } from '@mados/engine';
import { EXAMPLE_ID, Id, askedSelection, dbOf, invalid, keepAskedSelection, kept, one, placeOf, recordTool, type Place } from '@mados/record-core';
import { NeedsPerson, notByAPerson, setupProblem, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, loadRow, text, type Row } from '../objects.ts';
import { CAMPAIGN, MARKETING, keptSender, liveCampaign, zoneHere } from './common.ts';
import { askAgain } from './approval-state.ts';
import { SETTINGS_READ, judgeable } from './email-ab.ts';
import { WENT_OUT, emailsOfSends } from './email-list.ts';
import { BULK_STATUS, CAMPAIGNS_USING, EmailCampaign, LIST_READ, PREVIEW, SPAM_CHECK, TEMPLATE_READ, abRunOf, emailContentOf, emailOut, firstSendJobs, heldTest, jobStatuses, jobsOf, liveEmailStatuses, read, recipientsOf, statusOfSend, type AbRun, type AbTest, type EmailContent } from './email-campaigns.ts';
import { BoundedOffsetInstant, dateOf, instantAt, isTimeZone, offsetAt } from '@mados/shared/local-time';

export { jobsOf } from './email-campaigns.ts';

const EMAIL_CANCEL = 'email.bulk.cancel';

async function cancelEmails(context: ToolContext, jobs: readonly string[]): Promise<void> {
  for (let at = 0; at < jobs.length; at += 50) {
    const done = await context.tools.call(EMAIL_CANCEL, { bulkJobIds: jobs.slice(at, at + 50) });
    if (!done.ok && done.error.code !== 'unknown_tool') throw new ToolError(done.error);
  }
}
const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Sends to Contacts, not configuration.' } as const;
export const BULK_START = 'records.bulk.start';
export const BULK_GET = 'records.bulk.get';
export const BULK_CANCEL = 'records.bulk.cancel';
export const BULK_PAUSE = 'records.bulk.pause';
export const BULK_RESUME = 'records.bulk.resume';
const CONTACTS_LIST = 'contacts.list';
const OPEN_JOB = ['scheduled', 'queued', 'running', 'waiting'];
export const SEND_TOOL = 'email-campaigns.schedule';
export const LOG_SUMMARY = 'email-logs.summary';
export const LOG_RECIPIENTS = 'email-logs.recipients';
const Batch = z.object({ size: z.number().int().min(1).max(100_000), everyMinutes: z.number().int().min(1).max(366 * 24 * 60) });

const Sending = z.object({
  jobId: Id,
  status: z.enum(['scheduled', 'queued', 'running', 'waiting', 'finished', 'cancelled']),
  total: z.number().int(),
  done: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  notStarted: z.number().int(),
  waitingFor: z.object({ kind: z.string(), detail: z.string() }).nullable(),
});
type Sending = z.infer<typeof Sending>;

export const DECIDE_TOOL = 'email-campaigns.ab-test.decide';
const decideKey = (campaignId: string) => `email-ab-test:${campaignId}`;
const HOUR_MS = 3_600_000;

const Sent = EmailCampaign.extend({ sends: z.array(Sending).describe("Each send of the Campaign (the first, then each resend), as it stands; one you may not see is left out.") });
const Spam = z.object({ score: z.number(), warnings: z.array(z.object({ message: z.string() }).loose()) }).nullable();
export const BUSINESSES = 'sending-businesses.list';

export async function needsPostalAddress(context: ToolContext, purpose: string): Promise<void> {
  if (purpose !== 'marketing') return;
  const got = await context.tools.call(BUSINESSES, {});
  if (!got.ok) throw new ToolError(got.error);
  const here = placeOf(context.tenant).subAccountId;
  const list = (got.data as { sendingBusinesses?: { subAccountIds?: string[]; postalAddress?: unknown }[] }).sendingBusinesses ?? [];
  const business = list.find((b) => (b.subAccountIds ?? []).includes(here)) ?? list[0];
  if (business?.postalAddress === undefined || business.postalAddress === null) {
    throw setupProblem(invalid('id', "Marketing email must show the business's postal address, and there is none: add it to the Business profile in Settings, then send the Campaign."));
  }
}

interface Summary {
  emails: number;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  opens?: { unique: number; total: number };
  clicks?: { unique: number; total: number };
  bounced: number;
  bounces?: { hard: number; soft: number };
  unsubscribed: number;
  complained: number;
  machineOpens: number;
  machineClicks: number;
  openTracking: boolean;
  clickTracking: boolean;
  deliveredOpenTracked?: number;
  deliveredClickTracked?: number;
  expired: boolean;
  links: { url: string; clicks: number; machineClicks: number }[];
  waiting?: { date: string; emails: number }[];
}

function warmUpPlan(waiting: readonly { date: string; emails: number }[]): Sending['waitingFor'] {
  if (waiting.length === 0) return null;
  const total = waiting.reduce((n, w) => n + w.emails, 0);
  return { kind: 'warm-up', detail: `${total} email${total === 1 ? ' waits' : 's wait'} while the sending domain warms up: ${waiting.map((w) => `${w.emails} on ${w.date}`).join(', ')}.` };
}

export async function unschedule(context: ToolContext, db: ClientBase, place: Place, campaign: Row): Promise<{ batch: z.infer<typeof Batch> | null }> {
  const jobs = jobsOf(campaign);
  if (jobs.length === 0) return { batch: null };
  let batch: z.infer<typeof Batch> | null = null;
  for (const jobId of jobs) {
    const got = await context.tools.call(BULK_GET, { id: jobId });
    if (!got.ok && got.error.code === 'not_found') throw new ToolError({ code: 'forbidden', message: 'Only whoever scheduled this email Campaign, or an Admin, may take its send back; ask them.' });
    if (!got.ok) throw new ToolError(got.error);
    const job = got.data as { status: string; batch?: unknown };
    if (job.status !== 'scheduled') throw invalid('id', 'This email Campaign has started sending; what went cannot be taken back. Cancel the rest with email-campaigns.cancel.');
    const asked = Batch.safeParse(job.batch);
    if (batch === null && asked.success) batch = asked.data;
  }
  for (const jobId of jobs) await read(context, BULK_CANCEL, { id: jobId });
  await cancelEvents(db, decideKey(campaign.id));
  await db.query(`UPDATE email_ab_tests SET status = 'cancelled', updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status = 'testing'`, [
    place.subAccountId,
    place.accountId,
    campaign.id,
  ]);
  await db.query(`UPDATE campaigns SET bulk_job_ids = '{}' WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, campaign.id]);
  return { batch };
}

function splitTest(campaignId: string, ids: readonly string[], percent: number): { a: string[]; b: string[]; rest: string[] } {
  const key = new Map(ids.map((id) => [id, createHash('sha256').update(`${campaignId}:${id}`).digest('hex')]));
  const order = [...ids].sort((x, y) => ((key.get(x) ?? '') < (key.get(y) ?? '') ? -1 : 1));
  const test = Math.min(ids.length, Math.round((ids.length * percent) / 100));
  const half = Math.ceil(test / 2);
  return { a: order.slice(0, half), b: order.slice(half, test), rest: order.slice(test).sort() };
}

export function versionOf(c: EmailContent, version: 'a' | 'b'): { subject: string; previewText: string; templateId: string; templateName: string } {
  const v = version === 'b' ? c.abTest?.variant : undefined;
  return { subject: v?.subject ?? c.subject, previewText: v?.previewText ?? c.previewText, templateId: v?.templateId ?? c.templateId, templateName: v?.templateName ?? c.templateName };
}

function versionsWords(c: EmailContent, test: AbTest): string {
  const say = (version: 'a' | 'b') => {
    const v = versionOf(c, version);
    return `"${v.subject}"${test.variant.templateId === null ? '' : ` (template "${v.templateName}")`}`;
  };
  return `an A/B test sends ${say('a')} and ${say('b')} to ${test.testPercent}% of them, then the version with more ${test.judgeBy} to the rest after ${test.waitHours} hour${test.waitHours === 1 ? '' : 's'}`;
}

async function addJob(db: ClientBase, place: Place, id: string, jobId: string): Promise<void> {
  await db.query('UPDATE campaigns SET bulk_job_ids = array_append(bulk_job_ids, $4::uuid) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, jobId]);
}

async function sendsOf(context: ToolContext, row: Row): Promise<Sending[]> {
  const out: Sending[] = [];
  for (const jobId of jobsOf(row)) {
    const got = await context.tools.call(BULK_GET, { id: jobId });
    if (!got.ok) continue;
    const job = got.data as Omit<Sending, 'jobId'> & { id: string; waitingFor?: Sending['waitingFor'] };
    out.push({ jobId: job.id, status: job.status, total: job.total, done: job.done, skipped: job.skipped, failed: job.failed, notStarted: job.notStarted, waitingFor: job.waitingFor ?? null });
  }
  return out;
}

function liveStatus(row: Row, sends: readonly Sending[], run: AbRun | null): z.input<typeof EmailCampaign>['status'] {
  return statusOfSend(row, run, (id) => {
    const send = sends.find((s) => s.jobId === id);
    return send?.waitingFor?.kind === 'paused' ? 'paused' : send?.status;
  });
}

async function holdsTest(context: ToolContext, run: AbRun, words: string): Promise<void> {
  const got = await context.tools.call(BULK_GET, { id: run.jobA });
  if (!got.ok && got.error.code === 'not_found') throw new ToolError({ code: 'forbidden', message: words });
  if (!got.ok) throw new ToolError(got.error);
}

async function sentOut(context: ToolContext, row: Row): Promise<z.input<typeof Sent>> {
  const run = await abRunOf(dbOf(context), placeOf(context.tenant), row.id);
  const sends = await sendsOf(context, row);
  return { ...(await emailOut(context, row, run)), status: liveStatus(row, sends, run), sends };
}

const askOf = (parts: unknown): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function fixedRecipients(context: ToolContext, place: Place, tool: string, input: unknown, ask: string, find: () => Promise<string[]>, words: (n: number) => string): Promise<string[]> {
  const agent = notByAPerson(context);
  const asked = agent ? await askedSelection(dbOf(context), place, context, { tool, ask }) : null;
  const ids = asked ?? (await find());
  if (agent && context.approved !== true) {
    if (asked === null) keepAskedSelection(context, place, { tool, input, ask, ids });
    throw new NeedsPerson('bulk-send', words(ids.length), ids.length);
  }
  return ids;
}

interface SendOptions {
  subject?: string;
  templateId?: string;
  templateVersion?: number | null;
  at?: string;
  batch?: z.infer<typeof Batch>;
  sender?: DispatchSender;
  previewText?: string;
  window?: BulkWindow;
  zones?: readonly ZoneGroup[];
}

interface BulkWindow {
  days: number[];
  opens: string;
  closes: string;
  timeZone: string;
}
interface ZoneGroup {
  zone: string;
  at?: string;
  ids: string[];
}

async function windowOf(context: ToolContext, c: EmailContent): Promise<BulkWindow | undefined> {
  if (c.sendWindow === null) return undefined;
  return { days: c.sendWindow.days, opens: c.sendWindow.from, closes: c.sendWindow.to, timeZone: await zoneHere(context) };
}

async function zonesOf(context: ToolContext, ids: readonly string[], at: number | null, home: string): Promise<ZoneGroup[]> {
  const zoneOf = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 500) {
    const got = await read<{ contacts: { id: string; timeZone?: string | null }[] }>(context, CONTACTS_LIST, { ids: ids.slice(i, i + 500), limit: 500 });
    for (const contact of got.contacts) if (typeof contact.timeZone === 'string' && isTimeZone(contact.timeZone)) zoneOf.set(contact.id, contact.timeZone);
  }
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const zone = zoneOf.get(id) ?? home;
    const members = groups.get(zone);
    if (members === undefined) groups.set(zone, [id]);
    else members.push(id);
  }
  if (at === null) return [...groups].map(([zone, members]) => ({ zone, ids: members }));
  const date = dateOf(at, home);
  const wall = new Date(at + offsetAt(at, home)).toISOString().slice(11, 19);
  return [...groups].map(([zone, members]) => {
    const local = instantAt(date, wall, zone);
    return { zone, ...(local > context.now() ? { at: new Date(local).toISOString() } : {}), ids: members };
  });
}

async function startSend(context: ToolContext, row: Row, ids: readonly string[], options: SendOptions): Promise<{ jobId: string; templateVersion: number | null }> {
  const c = emailContentOf(row);
  const templateId = options.templateId ?? c.templateId;
  let templateVersion = options.templateVersion;
  if (templateVersion === undefined) {
    const template = await read<{ id: string; version?: number }>(context, TEMPLATE_READ, { id: templateId });
    templateVersion = typeof template.version === 'number' && template.version > 0 ? template.version : null;
  }
  const subject = options.subject ?? c.subject;
  const previewText = options.previewText ?? c.previewText;
  const job = await read<{ id: string }>(context, BULK_START, {
    kind: 'contact',
    selection: { ids: [...ids] },
    action: {
      type: 'send',
      channel: 'email',
      body: '',
      ...(subject === '' ? {} : { subject }),
      emailTemplateId: templateId,
      ...(templateVersion === null ? {} : { emailTemplateVersion: templateVersion }),
      ...(previewText.trim() === '' ? {} : { previewText }),
      ...(c.from === null ? {} : { from: c.from }),
      ...(c.fromName === null ? {} : { fromName: c.fromName }),
      ...(c.replyTo === null ? {} : { replyTo: c.replyTo }),
      purpose: c.purpose,
    },
    ...(options.batch === undefined ? {} : { batch: options.batch }),
    ...(options.at === undefined ? {} : { startAt: options.at }),
    ...(options.sender === undefined ? {} : { sender: options.sender }),
    ...(options.window === undefined ? {} : { window: options.window }),
    ...zonesFor(options.zones, ids),
    source: { module: MARKETING, id: row.id },
  });
  return { jobId: job.id, templateVersion };
}

function zonesFor(zones: readonly ZoneGroup[] | undefined, ids: readonly string[]): { zones?: ZoneGroup[] } {
  if (zones === undefined) return {};
  const mine = new Set(ids);
  const out = zones.map((g) => ({ ...g, ids: g.ids.filter((id) => mine.has(id)) })).filter((g) => g.ids.length > 0);
  return out.length === 0 ? {} : { zones: out };
}

async function summaryOf(context: ToolContext, row: Row, only?: readonly string[]): Promise<Summary | null> {
  const ids = only ?? jobsOf(row);
  if (ids.length === 0) return null;
  return read<Summary>(context, LOG_SUMMARY, { bulkJobIds: ids.slice(0, 50) });
}

async function plannedSends(context: ToolContext, row: Row, waiting: readonly { date: string; emails: number }[]): Promise<Sending[]> {
  const sends = await sendsOf(context, row);
  if (waiting.length === 0) return sends;
  const out: Sending[] = [];
  for (const send of sends) {
    const own = send.waitingFor !== null ? null : sends.length === 1 ? waiting : ((await summaryOf(context, row, [send.jobId]))?.waiting ?? []);
    out.push(own === null ? send : { ...send, waitingFor: warmUpPlan(own) });
  }
  return out;
}

const rate = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000);

export function emailSendTools(): AnyTool[] {
  const schedule = recordTool({
    name: 'email-campaigns.schedule',
    title: 'Send an email Campaign',
    description:
      "Sends an email Campaign now, at a time (at), or in batches (batch: so many every so many minutes), through the bulk send, only inside its send window (a batch due outside waits for the next opening), and when scheduled with recipientTimeZone at that local time in each recipient's zone: its recipients are fixed now; with an A/B test, both versions go to its test share and, after its wait, the version with the higher open or click rate (the first on a tie) goes to the rest; consent and suppression are checked for each Contact as their email goes (opted-out, bounced and DND Contacts are skipped with the reason), every email has a one-click unsubscribe, and the Wallet is reserved as it goes (the send waits, with Needs attention, when it cannot cover the next email). A Campaign waiting for its client's approval is sent once approved; one its client rejected is sent to the same approvers again, and nothing goes until they approve. An internal agent's send always needs a person's approval, naming the Contacts, and then goes to exactly those.",
    input: z.object({ id: Id, at: Instant.optional().describe('When it goes; now when absent.'), batch: Batch.optional() }),
    output: Sent.extend({ spam: Spam.describe("The spam check's findings as it was sent: a warning, never a block; null when the check could not run.") }),
    tables: ['campaigns', 'email_ab_tests', 'campaign_approvals'],
    actionClass: 'irreversible',
    undo: { none: 'Emails that went cannot be taken back; email-campaigns.cancel stops what has not gone.' },
    permission: { module: MARKETING, action: 'send' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: [BULK_START, BULK_GET, PREVIEW, LIST_READ, TEMPLATE_READ, SPAM_CHECK, BUSINESSES, SETTINGS_READ, CONTACTS_LIST],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, at: '2027-01-19T09:00:00.000Z', batch: { size: 50, everyMinutes: 60 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      if (jobsOf(before).length > 0 || !['draft', 'failed', 'scheduled'].includes(String(before['status']))) {
        if (jobsOf(before).length > 0) return kept(context, { ...(await sentOut(context, before)), spam: null });
        throw invalid('id', 'This Campaign is not a draft: it went, or it was cancelled.');
      }
      if (before['approval'] === 'requested') throw invalid('id', 'This Campaign is waiting for its client\'s approval; send it once it is approved.');
      if (before['approval'] === 'rejected') {
        const { row } = await changeRow(context, db, place, CAMPAIGN, before, { approval: 'requested', approval_comment: null });
        await askAgain(context, db, place, row);
        context.activity.event({ type: 'marketing.campaign.approval-needed-again', schemaVersion: 1, data: { campaignId: row.id } });
        return { ...(await sentOut(context, row)), spam: null };
      }
      if (input.at !== undefined && Date.parse(input.at) < context.now() - 60_000) throw invalid('at', 'That time has passed; choose a later one, or send it now.');
      const c = emailContentOf(before);
      if (c.templateId === '') throw invalid('id', 'Choose an Email template before sending.');
      await needsPostalAddress(context, c.purpose);
      const test = c.abTest;
      if (test !== null) await judgeable(context, test.judgeBy, c.purpose, 'id');
      const checked = await context.tools.call(SPAM_CHECK, { templateId: c.templateId, subject: c.subject, ...(c.from === null ? {} : { from: c.from }) });
      const spam = checked.ok ? (checked.data as { score: number; warnings: { message: string }[] }) : null;
      const ask = askOf({ id: before.id, version: Number(before['content_version']), at: input.at ?? null, batch: input.batch ?? null });
      const words = (n: number) =>
        `Sending the email Campaign "${text(before['name'])}" to ${n} Contact${n === 1 ? '' : 's'}${test === null ? '' : ` (${versionsWords(c, test)})`} needs a person's approval.`;
      const ids = await fixedRecipients(context, place, 'email-campaigns.schedule', input, ask, () => recipientsOf(context, c.audience), words);
      if (ids.length === 0) throw invalid('id', 'Its audience reaches no Contacts you can see; choose its audience first.');
      const later = input.at !== undefined && Date.parse(input.at) > context.now();
      const window = await windowOf(context, c);
      const zones = c.recipientTimeZone && later && input.at !== undefined ? await zonesOf(context, ids, Date.parse(input.at), window?.timeZone ?? (await zoneHere(context))) : undefined;
      const zonedStart = zones === undefined ? undefined : zones.every((g) => g.at !== undefined) ? zones.map((g) => g.at ?? '').sort()[0] : null;
      const startAt = zones === undefined ? (later ? input.at : undefined) : (zonedStart ?? undefined);
      const timing = {
        ...(startAt === undefined ? {} : { at: startAt }),
        ...(input.batch === undefined ? {} : { batch: input.batch }),
        ...(window === undefined ? {} : { window }),
        ...(zones === undefined ? {} : { zones }),
      };
      const jobIds: string[] = [];
      if (test === null) {
        jobIds.push((await startSend(context, before, ids, timing)).jobId);
      } else {
        const split = splitTest(before.id, ids, test.testPercent);
        if (split.b.length === 0) throw invalid('id', `Its test share reaches ${split.a.length} Contact${split.a.length === 1 ? '' : 's'}, and each version needs at least one: raise the test share, or remove the second version.`);
        const b = versionOf(c, 'b');
        const sentA = await startSend(context, before, split.a, timing);
        const sentB = await startSend(context, before, split.b, { ...timing, subject: b.subject, previewText: b.previewText, templateId: b.templateId });
        jobIds.push(sentA.jobId, sentB.jobId);
        const lastZone = zones === undefined ? null : zones.reduce((latest, g) => Math.max(latest, g.at === undefined ? context.now() : Date.parse(g.at)), context.now());
        const decideAt = new Date((lastZone ?? (later && input.at !== undefined ? Date.parse(input.at) : context.now())) + test.waitHours * HOUR_MS);
        await db.query(
          `INSERT INTO email_ab_tests (sub_account_id, account_id, campaign_id, job_a, job_b, version_a, version_b, remainder, judge_by, decide_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, $10)
           ON CONFLICT (sub_account_id, account_id, campaign_id) DO UPDATE SET job_a = EXCLUDED.job_a, job_b = EXCLUDED.job_b, version_a = EXCLUDED.version_a, version_b = EXCLUDED.version_b,
             remainder = EXCLUDED.remainder, judge_by = EXCLUDED.judge_by, decide_at = EXCLUDED.decide_at, status = 'testing', winner = NULL, rate_a = NULL, rate_b = NULL, decided_at = NULL,
             remainder_job = NULL, detail = NULL, updated_at = now(), version = email_ab_tests.version + 1`,
          [place.subAccountId, place.accountId, before.id, sentA.jobId, sentB.jobId, sentA.templateVersion, sentB.templateVersion, split.rest, test.judgeBy, decideAt.toISOString()],
        );
        await scheduleEvent(db, { key: decideKey(before.id), type: 'marketing.email-campaign.ab-test-due', data: { campaignId: before.id }, at: decideAt, now: context.now(), tool: DECIDE_TOOL });
      }
      for (const jobId of jobIds) await addJob(db, place, before.id, jobId);
      const { row } = await changeRow(context, db, place, CAMPAIGN, { ...before }, {
        status: later ? 'scheduled' : 'sending',
        scheduled_at: later && input.at !== undefined ? input.at : new Date(context.now()).toISOString(),
        scheduled_by: scheduledBy(context.tenant, 'email-campaigns.schedule'),
      });
      context.activity.event({
        type: later ? 'marketing.email-campaign.scheduled' : 'marketing.email-campaign.sending',
        schemaVersion: 1,
        data: { campaignId: row.id, bulkJobId: jobIds[0] ?? null, recipients: ids.length, ...(test === null ? {} : { abTest: { bulkJobIds: jobIds, testPercent: test.testPercent } }) },
      });
      return { ...(await sentOut(context, row)), spam };
    },
  });

  const cancel = recordTool({
    name: 'email-campaigns.cancel',
    title: 'Cancel an email Campaign',
    description:
      "Stops an email Campaign that has not finished: no more emails go, those sent stay sent, and it shows as cancelled. A scheduled one never starts, an A/B test's winner never goes to the rest, and emails held for a later day (a warming domain) never go, even on one that reads sent. One whose every email went is refused, nothing being left to stop (a resend still going is stopped, and the Campaign stays sent).",
    input: z.object({ id: Id }),
    output: Sent,
    tables: ['campaigns', 'email_ab_tests'],
    actionClass: 'irreversible',
    undo: { none: 'A cancelled send cannot be started again; make a copy and send that.' },
    permission: { module: MARKETING, action: 'send' },
    includes: [BULK_CANCEL, BULK_GET, BULK_STATUS, WENT_OUT, EMAIL_CANCEL],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      if (before['status'] === 'cancelled') return kept(context, await sentOut(context, before));
      const jobs = jobsOf(before);
      if (jobs.length === 0) throw invalid('id', 'This Campaign has not been sent; there is nothing to cancel.');
      const live = (await liveEmailStatuses(context, db, place, [before])).get(before.id);
      if (live === 'sent' || live === 'failed') {
        const statusOf = (await jobStatuses(context, jobs)) ?? new Map<string, string>();
        const going = jobs.filter((id) => !['finished', 'cancelled'].includes(statusOf.get(id) ?? 'finished'));
        if (going.length > 0) {
          for (const jobId of going) {
            const done = await context.tools.call(BULK_CANCEL, { id: jobId });
            if (!done.ok) throw new ToolError(done.error);
          }
          await cancelEmails(context, going);
          context.activity.event({ type: 'marketing.email-campaign.resend-cancelled', schemaVersion: 1, data: { campaignId: before.id, bulkJobIds: going } });
          return sentOut(context, before);
        }
        const emails = await emailsOfSends(context, jobs);
        if (emails === null) throw invalid('id', 'Whether any email of this Campaign still waits to go could not be read; try again.');
        if (!emails.waiting) throw invalid('id', 'Every email of this Campaign already went; there is nothing left to cancel.');
      }
      for (const jobId of jobs) {
        const done = await context.tools.call(BULK_CANCEL, { id: jobId });
        if (!done.ok) throw new ToolError(done.error);
      }
      await cancelEmails(context, jobs);
      await cancelEvents(db, decideKey(before.id));
      await db.query(`UPDATE email_ab_tests SET status = 'cancelled', updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status = 'testing'`, [
        place.subAccountId,
        place.accountId,
        before.id,
      ]);
      const { row } = await changeRow(context, db, place, CAMPAIGN, before, { status: 'cancelled' });
      context.activity.event({ type: 'marketing.email-campaign.cancelled', schemaVersion: 1, data: { campaignId: row.id } });
      return sentOut(context, row);
    },
  });

  const resend = recordTool({
    name: 'email-campaigns.resend',
    title: 'Resend an email Campaign to those who did not open it',
    description:
      'Sends a Campaign again (an A/B test\'s winner, once it went to the rest), with a new subject if given, to the Contacts its first send reached who did not open it (nothing, and kept, when there are none). Refused when opens were not tracked on that send, since nobody can tell who opened. Same checks as a send; an internal agent\'s needs a person\'s approval.',
    input: z.object({ id: Id, subject: z.string().trim().min(1).max(998).optional(), at: Instant.optional(), batch: Batch.optional() }),
    output: Sent,
    tables: ['campaigns'],
    actionClass: 'irreversible',
    undo: { none: 'Emails that went cannot be taken back.' },
    permission: { module: MARKETING, action: 'send' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: [BULK_START, BULK_GET, LOG_SUMMARY, LOG_RECIPIENTS, TEMPLATE_READ, BUSINESSES, SETTINGS_READ],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, subject: 'In case you missed it' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      const run = await abRunOf(db, place, before.id);
      const first = firstSendJobs(before, run);
      if (first.length === 0) throw invalid('id', 'This Campaign has not been sent yet; send it before resending.');
      if (run?.status === 'testing') throw invalid('id', 'Its A/B test has not picked a winner yet; resend once the winner went to the rest.');
      if (input.at !== undefined && Date.parse(input.at) < context.now() - 60_000) throw invalid('at', 'That time has passed; choose a later one, or send it now.');
      await needsPostalAddress(context, emailContentOf(before).purpose);
      const summary = await summaryOf(context, before, first);
      if (summary !== null && summary.emails > 0 && !summary.openTracking) throw invalid('id', 'Opens were not tracked when this Campaign was sent, so nobody can tell who did not open it.');
      const ask = askOf({ id: before.id, resend: jobsOf(before).length, subject: input.subject ?? null, at: input.at ?? null, batch: input.batch ?? null });
      const find = async () => (await read<{ contactIds: string[]; expired: boolean }>(context, LOG_RECIPIENTS, { bulkJobIds: first, event: 'not-opened' })).contactIds;
      const ids = await fixedRecipients(context, place, 'email-campaigns.resend', input, ask, find, (n) => `Resending the email Campaign "${text(before['name'])}" to ${n} Contact${n === 1 ? '' : 's'} who did not open it needs a person's approval.`);
      if (ids.length === 0) return kept(context, await sentOut(context, before));
      const later = input.at !== undefined && Date.parse(input.at) > context.now();
      const winner = run?.winner === 'b' ? versionOf(emailContentOf(before), 'b') : null;
      const window = await windowOf(context, emailContentOf(before));
      const { jobId } = await startSend(context, before, ids, {
        ...(window === undefined ? {} : { window }),
        ...(winner === null ? {} : { subject: winner.subject, previewText: winner.previewText, templateId: winner.templateId }),
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(later && input.at !== undefined ? { at: input.at } : {}),
        ...(input.batch === undefined ? {} : { batch: input.batch }),
      });
      await addJob(db, place, before.id, jobId);
      context.activity.event({ type: 'marketing.email-campaign.resent', schemaVersion: 1, data: { campaignId: before.id, bulkJobId: jobId, recipients: ids.length } });
      const row = await liveCampaign(db, place, before.id);
      return sentOut(context, row);
    },
  });

  const Figure = z.object({ count: z.number().int().nullable(), rate: z.number().nullable().describe('Of the delivered emails, 0 to 1; null when nothing was delivered or it was not tracked.') });
  const results = recordTool({
    name: 'email-campaigns.results.get',
    title: "See an email Campaign's results",
    description:
      "An email Campaign's results over all its sends: emails made for the recipients (emails: whether each went or not, cancelled ones too), sent (those that went), delivered and bounced (hard and soft apart; a soft bounce delivered after is none) with rates of the sent, as Statistics takes them, opened, clicked, unsubscribed and complained with rates of the delivered, opens and clicks unique (each email once: count and rate) and total (every open and click a person made: total), each link's clicks, and an A/B test's figures per version. Opens and clicks count people only, where tracking was on (null, not zero, where it was off); machine opens and clicks, such as security scanners' and Apple's mail privacy proxy's, count apart. expired says message events past the Sub-account's keeping time are gone, though the totals stay.",
    input: z.object({ id: Id }),
    output: z.object({
      campaignId: Id,
      emails: z.number().int().describe('The emails its sends made for their recipients, whether each went or not (blocked, held, failed and cancelled ones too; a recipient skipped before an email was made is counted only in its send\'s total).'),
      sent: z.number().int().describe('The emails that went to the receiving server (not blocked, held, failed or cancelled), as Statistics counts sent: the delivered and bounced rates are taken of it, since an email that never went was never attempted.'),
      delivered: Figure.extend({ rate: z.number().nullable().describe('Of the sent emails, 0 to 1; null while none went.') }),
      opened: Figure.extend({ rate: z.number().nullable().describe('Of the delivered emails sent with open tracking on, 0 to 1 (an email whose opens could not be seen never counts unopened); null when none was delivered or tracked.'), total: z.number().int().nullable().describe('Every open a person made (an email opened three times counts three); count is the unique opens.') }),
      clicked: Figure.extend({ rate: z.number().nullable().describe('Of the delivered emails sent with click tracking on, 0 to 1; null when none was delivered or tracked.'), total: z.number().int().nullable().describe('Every click a person made on any link; count is the unique clicks.') }),
      bounced: Figure.extend({
        rate: z.number().nullable().describe('Of the sent emails, 0 to 1; null while none went.'),
        hard: z.number().int().describe('Hard bounces: the address does not exist, or its server refuses for good (the address is suppressed).'),
        soft: z.number().int().describe('Soft bounces: a full mailbox or a busy server, never delivered after (an address that keeps bouncing softly is suppressed).'),
      }),
      unsubscribed: Figure,
      complained: Figure,
      machineOpens: z.number().int(),
      machineClicks: z.number().int(),
      openTracking: z.boolean(),
      clickTracking: z.boolean(),
      notTracked: z.object({ opens: z.number().int(), clicks: z.number().int() }).describe('Delivered emails left out of the open (click) rate, sent while that tracking was off.'),
      expired: z.boolean(),
      links: z.array(z.object({ url: z.string(), clicks: z.number().int(), machineClicks: z.number().int() })),
      sends: z.array(Sending),
      versions: z
        .array(
          z.object({
            version: z.enum(['a', 'b']),
            subject: z.string(),
            templateId: Id,
            winner: z.boolean(),
            delivered: z.number().int(),
            opened: z.number().int().nullable(),
            clicked: z.number().int().nullable(),
            openRate: z.number().nullable(),
            clickRate: z.number().nullable(),
          }),
        )
        .describe("An A/B test's two versions, each over every email of it (the winner's with the rest's); empty without a test."),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [LOG_SUMMARY, BULK_GET],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveCampaign(db, place, input.id, false, 'email');
      const run = heldTest(row, await abRunOf(db, place, row.id));
      const c = emailContentOf(row);
      const versions = [];
      if (run !== null) {
        for (const version of ['a', 'b'] as const) {
          const jobs = [version === 'a' ? run.jobA : run.jobB, ...(run.winner === version && run.remainderJob !== null ? [run.remainderJob] : [])];
          const v = await summaryOf(context, row, jobs);
          const delivered = v?.delivered ?? 0;
          const v2 = versionOf(c, version);
          versions.push({
            version,
            subject: v2.subject,
            templateId: v2.templateId,
            winner: run.winner === version,
            delivered,
            opened: v === null || v.openTracking ? (v?.opened ?? 0) : null,
            clicked: v === null || v.clickTracking ? (v?.clicked ?? 0) : null,
            openRate: v !== null && v.openTracking ? rate(v.opened, v.deliveredOpenTracked ?? delivered) : null,
            clickRate: v !== null && v.clickTracking ? rate(v.clicked, v.deliveredClickTracked ?? delivered) : null,
          });
        }
      }
      const s = (await summaryOf(context, row)) ?? { emails: 0, sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0, complained: 0, machineOpens: 0, machineClicks: 0, openTracking: true, clickTracking: true, expired: false, links: [] };
      const of = (n: number) => ({ count: n, rate: rate(n, s.delivered) });
      return {
        campaignId: row.id,
        emails: s.emails,
        sent: s.sent,
        delivered: { count: s.delivered, rate: rate(s.delivered, s.sent) },
        opened: { count: s.openTracking ? s.opened : null, rate: s.openTracking ? rate(s.opened, s.deliveredOpenTracked ?? s.delivered) : null, total: s.openTracking ? (s.opens?.total ?? s.opened) : null },
        clicked: { count: s.clickTracking ? s.clicked : null, rate: s.clickTracking ? rate(s.clicked, s.deliveredClickTracked ?? s.delivered) : null, total: s.clickTracking ? (s.clicks?.total ?? s.clicked) : null },
        bounced: { count: s.bounced, rate: rate(s.bounced, s.sent), hard: s.bounces?.hard ?? 0, soft: s.bounces?.soft ?? 0 },
        unsubscribed: of(s.unsubscribed),
        complained: of(s.complained),
        machineOpens: s.machineOpens,
        machineClicks: s.machineClicks,
        openTracking: s.openTracking,
        clickTracking: s.clickTracking,
        notTracked: { opens: s.delivered - (s.deliveredOpenTracked ?? s.delivered), clicks: s.delivered - (s.deliveredClickTracked ?? s.delivered) },
        expired: s.expired,
        links: s.links,
        sends: await plannedSends(context, row, s.waiting ?? []),
        versions,
      };
    },
  });

  const usage = recordTool({
    name: CAMPAIGNS_USING,
    title: 'Find the email Campaigns still to go from a sending domain',
    description:
      "The email Campaigns that still have email to send from a sending domain, soonest first, so the domain is not removed under them (email-domains.delete asks it): one scheduled for later, one going out in batches or testing two versions with the rest to follow, and one whose emails wait (jobIds: its sends that Email says still hold emails for a later day), until its last email is on its way and not after. With unnamed, also those that name no sender and so go from the Sub-account's default one.",
    input: z.object({ domain: z.string().trim().toLowerCase().min(1).max(253), unnamed: z.boolean().optional(), jobIds: z.array(Id).max(200).optional() }),
    output: z.object({ campaigns: z.array(z.object({ id: Id, name: z.string(), from: z.string().nullable(), scheduledAt: z.string().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [BULK_STATUS],
    copy: COPY,
    examples: [{ domain: 'acme.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await db.query<Row>(
        `SELECT * FROM campaigns
          WHERE sub_account_id = $1 AND account_id = $2 AND type = 'email' AND deleted_at IS NULL AND status IN ('scheduled', 'sending')
            AND (lower(split_part(content->>'from', '@', 2)) = $3 OR ($4 AND content->>'from' IS NULL))
          ORDER BY coalesce(scheduled_at, updated_at) DESC, id LIMIT 200`,
        [place.subAccountId, place.accountId, input.domain, input.unnamed === true],
      );
      const waiting = new Set(input.jobIds ?? []);
      const all = found.rows.flatMap(jobsOf);
      const read = all.length === 0 ? null : await context.tools.call(BULK_STATUS, { ids: all.slice(0, 1000) });
      if (read !== null && !read.ok) throw new ToolError(read.error);
      const statusOf = new Map((read === null ? [] : (read.data as { jobs: { id: string; status: string }[] }).jobs).map((j) => [j.id, j.status]));
      const campaigns = [];
      for (const row of found.rows) {
        const jobs = jobsOf(row);
        const run = await abRunOf(db, place, String(row['id']));
        const going = (id: string) => !['finished', 'cancelled', undefined].includes(statusOf.get(id));
        const toGo =
          jobs.length === 0 || jobs.some(going) || run?.status === 'testing' || jobs.some((id) => waiting.has(id) && statusOf.get(id) !== 'cancelled');
        if (!toGo) continue;
        campaigns.push({ id: String(row['id']), name: text(row['name']), from: emailContentOf(row).from, scheduledAt: row['scheduled_at'] instanceof Date ? row['scheduled_at'].toISOString() : null });
      }
      campaigns.sort((a, b) => (a.scheduledAt ?? '9').localeCompare(b.scheduledAt ?? '9'));
      return { campaigns: campaigns.slice(0, 50) };
    },
  });

  const contacts = recordTool({
    name: 'email-campaigns.results.contacts',
    title: 'List the Contacts behind a result',
    description:
      "The Contacts behind one of a Campaign's results (opened, clicked, bounced, unsubscribed, or not opened; clicked one link with url), as you may see them, to tag, add to a workflow or export. A link the Campaign does not contain is refused, naming it. expired says the detail is past the Sub-account's keeping time, so the list is empty though the totals stay.",
    input: z.object({ id: Id, event: z.enum(['opened', 'clicked', 'bounced', 'unsubscribed', 'not-opened']), url: z.url().max(2_000).optional() }),
    output: z.object({ contactIds: z.array(Id), expired: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [LOG_SUMMARY, LOG_RECIPIENTS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, event: 'clicked' }],
    handler: async (input, context) => {
      const row = await liveCampaign(dbOf(context), placeOf(context.tenant), input.id, false, 'email');
      const jobs = jobsOf(row);
      if (input.url !== undefined && input.event !== 'clicked') throw invalid('url', 'A link narrows only the Contacts who clicked.');
      if (jobs.length === 0) {
        if (input.url !== undefined) throw invalid('url', `The Campaign holds no link ${input.url}: it has not been sent.`);
        return { contactIds: [], expired: false };
      }
      if (input.url !== undefined) {
        const summary = await summaryOf(context, row);
        if (!(summary?.links ?? []).some((l) => l.url === input.url)) throw invalid('url', `The Campaign holds no link ${input.url}.`);
      }
      return read<{ contactIds: string[]; expired: boolean }>(context, LOG_RECIPIENTS, { bulkJobIds: jobs.slice(0, 50), event: input.event, ...(input.url === undefined ? {} : { url: input.url }) });
    },
  });

  const decide = recordTool({
    name: DECIDE_TOOL,
    title: "Send an email A/B test's winner to the rest",
    description:
      "For the platform's timers only: once an email Campaign's A/B test has waited its hours, the version with the higher open or click rate in the test (the first on a tie) goes to the rest of the recipients fixed when it was sent, through the bulk send, for whoever sent the Campaign; consent is checked for each Contact as their email goes, so one who unsubscribed meanwhile is skipped. When it cannot go (whoever sent it lost the right), Needs attention says why.",
    input: DueEvent,
    output: z.object({ campaignId: Id.nullable(), winner: z.enum(['a', 'b']).nullable(), rest: z.number().int(), bulkJobId: Id.nullable() }),
    tables: ['email_ab_tests', 'campaigns'],
    actionClass: 'irreversible',
    undo: { none: 'Emails that went cannot be taken back; email-campaigns.cancel stops what has not gone.' },
    principals: ['system'],
    platformCalls: [LOG_SUMMARY, BULK_START, TEMPLATE_READ, BULK_STATUS, SETTINGS_READ, CONTACTS_LIST],
    permission: { module: MARKETING, action: 'send' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'marketing.email-campaign.ab-test-due', recordKind: null, recordId: null, data: { campaignId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-19T13:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { campaignId: null, winner: null, rest: 0, bulkJobId: null };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['campaignId'] === 'string' && Id.safeParse(input.data['campaignId']).success ? input.data['campaignId'] : null;
      if (id === null) return kept(context, none);
      const test = await one<Row>(db, 'SELECT * FROM email_ab_tests WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      const row = await loadRow(db, place, CAMPAIGN, id);
      if (!test || test['status'] !== 'testing' || !row || row['deleted_at'] !== null || row['status'] === 'cancelled') return kept(context, { ...none, campaignId: id });
      const paused = await jobStatuses(context, [String(test['job_a']), String(test['job_b'])]);
      if (test['paused_at'] !== null || (paused !== null && [...paused.values()].includes('paused'))) {
        await scheduleEvent(db, { key: decideKey(id), type: 'marketing.email-campaign.ab-test-due', data: { campaignId: id }, at: new Date(context.now() + HOUR_MS), now: context.now(), tool: DECIDE_TOOL });
        return kept(context, { ...none, campaignId: id });
      }
      const judgeBy = test['judge_by'] === 'clicks' ? 'clicks' : 'opens';
      const rateOf = async (jobId: string): Promise<number> => {
        const s = await summaryOf(context, row, [jobId]);
        const over = judgeBy === 'opens' ? (s?.deliveredOpenTracked ?? s?.delivered) : (s?.deliveredClickTracked ?? s?.delivered);
        if (s === null || !over) return 0;
        return (judgeBy === 'opens' ? s.opened : s.clicked) / over;
      };
      const rateA = await rateOf(String(test['job_a']));
      const rateB = await rateOf(String(test['job_b']));
      const winner: 'a' | 'b' = rateB > rateA ? 'b' : 'a';
      const rest = (test['remainder'] as string[] | null) ?? [];
      const c = emailContentOf(row);
      let bulkJobId: string | null = null;
      let failed: string | null = null;
      if (rest.length > 0) {
        const v = versionOf(c, winner);
        const sender = keptSender(row['scheduled_by']);
        const versionKept = test[winner === 'a' ? 'version_a' : 'version_b'];
        try {
          const window = await windowOf(context, c);
          const tested = (await read<{ jobs: { id: string; batch: z.infer<typeof Batch> | null; zoned: boolean }[] }>(context, BULK_STATUS, { ids: [String(test['job_a'])] })).jobs[0];
          const zones = tested?.zoned === true ? await zonesOf(context, rest, null, window?.timeZone ?? (await zoneHere(context))) : undefined;
          const started = await startSend(context, row, rest, {
            ...(window === undefined ? {} : { window }),
            ...(tested?.batch ? { batch: tested.batch } : {}),
            ...(zones === undefined ? {} : { zones }),
            subject: v.subject,
            previewText: v.previewText,
            templateId: v.templateId,
            templateVersion: versionKept === null || versionKept === undefined ? null : Number(versionKept),
            ...(sender === null ? {} : { sender }),
          });
          bulkJobId = started.jobId;
          await addJob(db, place, id, bulkJobId);
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          failed = error.message;
        }
      }
      await db.query(
        `UPDATE email_ab_tests SET status = $4, winner = $5, rate_a = $6, rate_b = $7, decided_at = $8, remainder_job = $9, detail = $10, updated_at = now(), version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3`,
        [place.subAccountId, place.accountId, id, failed === null ? 'decided' : 'failed', winner, rateA.toFixed(5), rateB.toFixed(5), new Date(context.now()).toISOString(), bulkJobId, failed],
      );
      context.activity.event({
        type: 'marketing.email-campaign.ab-test-decided',
        schemaVersion: 1,
        data: {
          campaignId: id,
          winner,
          judgeBy,
          rateA,
          rateB,
          rest: rest.length,
          bulkJobId,
          ...(failed === null
            ? {}
            : {
                attention: {
                  key: `email-ab-test-failed:campaign:${id}`,
                  kind: 'email-ab-test-failed',
                  title: `The winner of "${text(row['name'])}" did not go to the rest`,
                  detail: `Version ${winner.toUpperCase()} won its A/B test, but sending it to the other ${rest.length} Contact${rest.length === 1 ? '' : 's'} was refused: ${failed} Send them a copy of the Campaign instead.`,
                  about: { kind: CAMPAIGN.kind, id },
                  right: { module: MARKETING, action: 'send' },
                },
              }),
        },
      });
      return { campaignId: id, winner, rest: rest.length, bulkJobId };
    },
  });

  const pause = recordTool({
    name: 'email-campaigns.pause',
    title: 'Pause an email Campaign',
    description:
      "Pauses an email Campaign that is sending or scheduled: no further batch of it goes (a round already handing its emails over, a few hundred at most, finishes, and emails already queued go) and it shows as paused until email-campaigns.resume carries on with those not yet sent. An A/B test's winner waits too. Only whoever sent it, or an Admin, may pause its send.",
    input: z.object({ id: Id }),
    output: Sent,
    tables: ['bulk_jobs', 'email_ab_tests'],
    actionClass: 'compensatable',
    permission: { module: MARKETING, action: 'send' },
    includes: [BULK_PAUSE, BULK_GET, BULK_STATUS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      const jobs = jobsOf(before);
      if (jobs.length === 0) throw invalid('id', 'This Campaign has not been sent or scheduled; there is nothing to pause.');
      const statusOf = (await jobStatuses(context, jobs)) ?? new Map<string, string>();
      const going = jobs.filter((id) => OPEN_JOB.includes(statusOf.get(id) ?? 'finished'));
      const run = await abRunOf(db, place, before.id);
      const testing = run !== null && run.status === 'testing' && jobs.includes(run.jobA);
      if (going.length === 0 && !(testing && run?.pausedAt === null)) {
        if (jobs.some((id) => statusOf.get(id) === 'paused') || (testing && run?.pausedAt !== null)) return kept(context, await sentOut(context, before));
        throw invalid('id', 'Every email of this Campaign already went, or it was cancelled; there is nothing left to pause.');
      }
      if (testing && run?.pausedAt === null) {
        await holdsTest(context, run, 'Only whoever sent this email Campaign, or an Admin, may pause it; ask them.');
        await db.query('UPDATE email_ab_tests SET paused_at = now(), updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3', [place.subAccountId, place.accountId, before.id]);
      }
      for (const jobId of going) {
        const done = await context.tools.call(BULK_PAUSE, { id: jobId });
        if (!done.ok && done.error.code === 'not_found') throw new ToolError({ code: 'forbidden', message: 'Only whoever sent this email Campaign, or an Admin, may pause it; ask them.' });
        if (!done.ok) throw new ToolError(done.error);
      }
      context.activity.event({ type: 'marketing.email-campaign.paused', schemaVersion: 1, data: { campaignId: before.id, bulkJobIds: going } });
      return sentOut(context, before);
    },
  });

  const resume = recordTool({
    name: 'email-campaigns.resume',
    title: 'Resume a paused email Campaign',
    description:
      "Carries on an email Campaign a person paused, with the Contacts not yet sent to (nobody gets it twice), at its batches and inside its send window; a scheduled one keeps its time, and an A/B test's winner goes once its wait is over. An internal agent's resume needs a person's approval, as sending does.",
    input: z.object({ id: Id }),
    output: Sent,
    tables: ['bulk_jobs', 'email_ab_tests'],
    actionClass: 'compensatable',
    permission: { module: MARKETING, action: 'send' },
    sensitive: { kind: 'bulk-send', agentsOnly: true },
    includes: [BULK_RESUME, BULK_GET, BULK_STATUS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'email');
      const jobs = jobsOf(before);
      const statusOf = (await jobStatuses(context, jobs)) ?? new Map<string, string>();
      const paused = jobs.filter((id) => statusOf.get(id) === 'paused');
      const held = await abRunOf(db, place, before.id);
      const testPaused = held !== null && held.status === 'testing' && held.pausedAt !== null;
      if (paused.length === 0 && !testPaused) {
        if (jobs.some((id) => OPEN_JOB.includes(statusOf.get(id) ?? 'finished'))) return kept(context, await sentOut(context, before));
        throw invalid('id', 'This Campaign is not paused; there is nothing to resume.');
      }
      if (testPaused && held !== null) {
        await holdsTest(context, held, 'Only whoever sent this email Campaign, or an Admin, may resume it; ask them.');
        await db.query('UPDATE email_ab_tests SET paused_at = NULL, updated_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3', [place.subAccountId, place.accountId, before.id]);
      }
      for (const jobId of paused) {
        const done = await context.tools.call(BULK_RESUME, { id: jobId });
        if (!done.ok && done.error.code === 'not_found') throw new ToolError({ code: 'forbidden', message: 'Only whoever sent this email Campaign, or an Admin, may resume it; ask them.' });
        if (!done.ok) throw new ToolError(done.error);
      }
      const run = await abRunOf(db, place, before.id);
      if (run !== null && run.status === 'testing' && Date.parse(run.decideAt) <= context.now()) {
        await scheduleEvent(db, { key: decideKey(before.id), type: 'marketing.email-campaign.ab-test-due', data: { campaignId: before.id }, at: new Date(context.now()), now: context.now(), tool: DECIDE_TOOL });
      }
      context.activity.event({ type: 'marketing.email-campaign.resumed', schemaVersion: 1, data: { campaignId: before.id, bulkJobIds: paused } });
      return sentOut(context, before);
    },
  });

  return [schedule, cancel, resend, results, usage, contacts, decide, pause, resume];
}
