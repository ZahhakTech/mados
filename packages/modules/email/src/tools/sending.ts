// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import { SEND_LIMIT_CHECK, enqueueSend, holdOutsideSendLimit, scheduledBy, withdrawSends, type DispatchCharge, type DispatchConsent } from '@mados/engine';
import { htmlText } from '@mados/pages';
import { dbOf, EXAMPLE_ID, Id, invalid, kept, notFound, one, placeOf, type Place, PRINCIPALS, recordTool, rows } from '@mados/record-core';
import { AUTO_GENERATED, STILL_DUE_TOOLS, copyStopped, escapeHtml, linkOrigin, normaliseEmail, type StillDue, walletNotSent, walletRefused } from '@mados/shared';
import { ToolError, claimsPart, estimateAt, internalField, maskAppLinks, notByAPerson, recordUsage, setupProblem, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { addressAt, addressKey, callTool, contactOf, passUp, seesContact, senderName, subAccountName, userOf } from '../common.ts';
import { SystemEmail, frameSystemEmail, systemAllowed } from '../system-email.ts';
import { isPlain } from '../document.ts';
import { EMAIL as EMAIL_KIND, loadRow, logChange, type Row } from '../objects.ts';
import { neutralFrom, type EmailDeps } from '../providers.ts';
import { Attachment, type BlockReason, EmailRecord, HeaderText, Instant, type NotSentTo, ONE_LINE, Purpose, TemplateValues } from '../schemas.ts';
import { LINK_TOKEN_KIND, linkExpiry, linkUrl, signLink, type LinkClaims } from '../tokens.ts';
import { canSend, connectSending, defaultSender, liveDomain, senderByAddress, verifiedReplyTo, warmUpPlace, type DomainRow, type SenderRow } from './domains.ts';
import { checkAddress, validationSettings } from './settings.ts';
import { atVersion, liveTemplate, renderTemplate } from './templates.ts';

const CONVERSATION_PURPOSE = 'informational:conversation';

export const EMAIL_ITEM = 'email.out';
const EMAIL_GUIDE_MICROS = 100;
const MAX_RECIPIENTS = 50;
const CAP_RETRY_SECONDS = 15 * 60;
const BY_MACHINE: ReadonlySet<string> = new Set(['system', 'workflow', 'live-ai-agent']);

export const recipientsOf = (e: { to_addresses: string[]; cc_addresses: string[]; bcc_addresses: string[] }): number =>
  e.to_addresses.length + e.cc_addresses.length + e.bcc_addresses.length;

export interface EmailRow extends Row {
  charged: boolean;
  track_opens: boolean;
  track_clicks: boolean;
  own_provider: string | null;
  own_provider_id: string | null;
  message_id: string | null;
  contact_id: string | null;
  mailbox_id: string | null;
  from_address: string;
  to_addresses: string[];
  cc_addresses: string[];
  bcc_addresses: string[];
  copies_not_sent: NotSentTo[];
  subject: string;
  purpose: string;
  topic: string | null;
  status: z.infer<typeof EmailRecord>['status'];
  block_reason: BlockReason | null;
  status_detail: string | null;
  reply_to: string | null;
  provider_id: string | null;
  via: 'ours' | 'mailbox' | 'own-provider';
  test: boolean;
  sent_at: Date | null;
  due_at: Date | null;
  delivered_at: Date | null;
  opened_at: Date | null;
  clicked_at: Date | null;
  bounce: { kind: string; at: string } | null;
  validation: { result: string; checkedAt: string } | null;
  created_at: Date;
}

export function emailOut(row: EmailRow): z.input<typeof EmailRecord> {
  return {
    id: row.id,
    messageId: row.message_id,
    contactId: row.contact_id,
    from: row.from_address,
    to: row.to_addresses,
    subject: row.subject,
    purpose: row.purpose,
    topic: row.topic,
    status: row.status,
    blockReason: row.block_reason,
    statusDetail: row.status_detail,
    notSentTo: row.copies_not_sent ?? [],
    replyTo: row.reply_to,
    providerId: row.provider_id,
    mailboxId: row.mailbox_id,
    via: row.via,
    test: row.test,
    sentAt: row.sent_at?.toISOString() ?? null,
    dueAt: row.due_at?.toISOString() ?? null,
    deliveredAt: row.delivered_at?.toISOString() ?? null,
    openedAt: row.opened_at?.toISOString() ?? null,
    clickedAt: row.clicked_at?.toISOString() ?? null,
    bounce: row.bounce ? { kind: row.bounce.kind as never, at: new Date(row.bounce.at).toISOString() } : null,
    validation: row.validation ? { result: row.validation.result as never, checkedAt: new Date(row.validation.checkedAt).toISOString() } : null,
  };
}

export interface NewEmail {
  id?: string;
  to: string[];
  cc: string[];
  bcc?: string[];
  contactId: string | null;
  messageId: string | null;
  mailboxId: string | null;
  templateId: string | null;
  from: string;
  fromName: string | null;
  subject: string;
  html: string | null;
  text: string | null;
  attachments: z.infer<typeof Attachment>[];
  headers?: Record<string, string>;
  purpose: string;
  topic: string | null;
  status: EmailRow['status'];
  blockReason: BlockReason | null;
  statusDetail: string | null;
  replyTo: string | null;
  via: EmailRow['via'];
  ownProvider?: { id: string; provider: string } | null;
  test: boolean;
  dueAt: Date | null;
  replyThread?: ReplyThread | null;
  validation?: { result: string; checkedAt: string } | null;
  stillDue?: StillDue | null;
  bulkJobId?: string | null;
  charged?: boolean;
  reservationId?: string | null;
  tracking?: Tracking;
}

export interface Tracking {
  opens: boolean;
  clicks: boolean;
}

export const EMAIL_TRACKING = 'tracking.email.get';

async function trackingOf(context: ToolContext, purpose: string, countries: (string | null)[]): Promise<Tracking> {
  const tracking = { opens: true, clicks: true };
  for (const country of new Set(countries)) {
    const asked = await callTool(context, EMAIL_TRACKING, { purpose, ...(country === null ? {} : { country }) }, `tracking:${country ?? 'unknown'}`);
    if (!asked.ok) {
      if (asked.error.code === 'unknown_tool') break;
      throw passUp(asked);
    }
    const one = asked.data as Tracking;
    tracking.opens &&= one.opens;
    tracking.clicks &&= one.clicks;
  }
  return tracking;
}

export interface ReplyThread {
  providerId: string;
  threadId?: string;
  messageId?: string;
  references?: string[];
}

export function dispatchChannel(via: EmailRow['via'], ownProvider: string | null = null): string {
  if (via === 'own-provider' && ownProvider !== null) return `email:${ownProvider}`;
  return via === 'mailbox' ? 'mailbox' : 'email';
}

async function ownProviderFor(context: ToolContext, domainId: string): Promise<{ id: string; provider: string } | null> {
  const listed = await context.tools.call('own-providers.list', { kind: 'email' });
  if (!listed.ok) return null;
  const found = (listed.data as { providers: { id: string; provider: string; domainIds: string[]; status: string }[] }).providers.find((p) => p.status !== 'disconnected' && p.domainIds.includes(domainId));
  return found ? { id: found.id, provider: found.provider } : null;
}

export async function insertEmail(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, e: NewEmail): Promise<EmailRow> {
  const id = e.id ?? uuidv7();
  if (!ONE_LINE.test(e.subject)) throw invalid('subject', 'The subject must be one line: no line breaks or other control characters.');
  if (e.fromName !== null && !ONE_LINE.test(e.fromName)) throw invalid('fromName', "The sender's name must be one line: no line breaks or other control characters.");
  const gate = await gateOf(context, db, place, deps, { status: e.status, to: e.to, cc: e.cc, bcc: e.bcc ?? [], contactId: e.contactId, purpose: e.purpose, topic: e.topic });
  if (gate.stop) Object.assign(e, { status: gate.stop.status, blockReason: gate.stop.reason, statusDetail: gate.stop.detail, dueAt: gate.stop.dueAt ?? null });
  const notSentTo = gate.stop ? [] : notSentOf(gate.dropped);
  if (notSentTo.length > 0) Object.assign(e, withoutDropped(e.cc, e.bcc ?? [], gate.dropped));
  const queued = e.status === 'queued' || (e.status === 'held' && e.dueAt !== null);
  const keeps = queued || (e.status === 'blocked' && e.blockReason === 'wallet-empty');
  const html = e.html === null ? null : maskAppLinks(e.html);
  const text = e.text === null ? null : maskAppLinks(e.text);
  await db.query(
    `INSERT INTO email_messages (sub_account_id, account_id, id, message_id, contact_id, mailbox_id, template_id, from_address, from_name, to_addresses, cc_addresses,
       subject, html, text, attachments, headers, purpose, topic, status, block_reason, status_detail, reply_to, via, test, due_at, created_by_kind, created_by_id, created_at, bcc_addresses,
       own_provider, own_provider_id, reply_thread, validation, charged, track_opens, track_clicks, still_due, bulk_job_id, send_html, send_text, copies_not_sent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33::jsonb, $34, $35, $36, $37::jsonb, $38, $39, $40, $41::jsonb)`,
    [
      place.subAccountId,
      place.accountId,
      id,
      e.messageId,
      e.contactId,
      e.mailboxId,
      e.templateId,
      e.from,
      e.fromName,
      e.to,
      e.cc,
      e.subject,
      html,
      text,
      JSON.stringify(e.attachments),
      JSON.stringify(e.headers ?? {}),
      e.purpose,
      e.topic,
      e.status,
      e.blockReason,
      e.statusDetail,
      e.replyTo,
      e.via,
      e.test,
      e.dueAt,
      context.tenant.principal.kind,
      context.tenant.principal.id,
      new Date(deps.now()),
      e.bcc ?? [],
      e.ownProvider?.provider ?? null,
      e.ownProvider?.id ?? null,
      e.replyThread ? JSON.stringify(e.replyThread) : null,
      e.validation ? JSON.stringify(e.validation) : null,
      e.charged === true,
      e.tracking?.opens === true,
      e.tracking?.clicks === true,
      e.stillDue ? JSON.stringify(e.stillDue) : null,
      e.bulkJobId ?? null,
      keeps && html !== e.html ? e.html : null,
      keeps && text !== e.text ? e.text : null,
      JSON.stringify(notSentTo),
    ],
  );
  const row = await loadRow(db, place, EMAIL_KIND, id);
  if (!row) throw new Error('the new email is missing');
  logChange(context, EMAIL_KIND, null, row);
  if (queued) await queueEmail(context, db, deps, { id, status: e.status, dueAt: e.dueAt, via: e.via, ownProvider: e.ownProvider?.provider ?? null, purpose: e.purpose, reservationId: e.reservationId ?? null, contactId: e.contactId });
  return row as EmailRow;
}

async function gateOf(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, e: Omit<GateInput, 'leaving'> & { status: EmailRow['status'] }): Promise<Gate> {
  if (e.status !== 'queued' && e.status !== 'held') return { stop: null, dropped: [] };
  await holdOutsideSendLimit(context, { to: [...e.to, ...e.cc, ...e.bcc] });
  return sendGate(context, db, place, deps, { to: e.to, cc: e.cc, bcc: e.bcc, contactId: e.contactId, purpose: e.purpose, topic: e.topic });
}

async function queueEmail(
  context: ToolContext,
  db: ClientBase,
  deps: EmailDeps,
  e: { id: string; status: EmailRow['status']; dueAt: Date | null; via: EmailRow['via']; ownProvider: string | null; purpose: string; reservationId: string | null; contactId: string | null },
): Promise<void> {
  const waits = e.status === 'held' && e.dueAt !== null;
  await enqueueSend(db, {
    id: e.id,
    module: 'email',
    channel: dispatchChannel(e.via, e.ownProvider),
    purpose: e.purpose,
    afterSeconds: waits && e.dueAt ? (e.dueAt.getTime() - deps.now()) / 1000 : null,
    reservationId: e.status === 'queued' ? e.reservationId : null,
    ...(waits ? { sender: scheduledBy(context.tenant, 'email.send') } : {}),
    contactId: e.contactId,
  });
}

function healthStop(domain: DomainRow): Stop {
  return { status: 'held', reason: 'health-paused', detail: `Held: marketing email from ${domain.domain} is paused for sending health. ${domain.paused_reason ?? ''}`.trim(), dueAt: null };
}

async function warmUpStop(db: ClientBase, place: Place, domain: DomainRow, now: number): Promise<Stop | null> {
  const wait = await warmUpPlace(db, place, domain, now);
  return wait ? { status: 'held', reason: 'warm-up', detail: `Held: ${domain.domain} is warming up and has sent its ${wait.dailyLimit} emails for today; it goes on ${wait.dueAt.toISOString().slice(0, 10)}.`, dueAt: wait.dueAt } : null;
}

export interface Stop {
  status: 'blocked' | 'held';
  reason: BlockReason;
  detail: string;
  dueAt?: Date | null;
  why?: string;
}

const day = (value: Date | string) => new Date(value).toISOString().slice(0, 10);

export async function suppressionStop(db: ClientBase, place: Place, to: string, purpose: string, topic: string | null, now: number): Promise<Stop | null> {
  const platform = await one<{ bounce_kind: string | null; at: Date }>(
    db,
    'SELECT bounce_kind, at FROM email_platform_suppressions($1::text[]) WHERE expires_at IS NULL OR expires_at > $2 LIMIT 1',
    [[to], new Date(now)],
  );
  if (platform) {
    return { status: 'blocked', reason: 'suppressed', detail: `Not sent: email to ${to} bounced on ${day(platform.at)} because the mailbox does not exist, so no business can email it for now.`, why: 'bounced' };
  }
  const own = await rows<{ reason: 'bounce' | 'complaint' | 'unsubscribe'; at: Date }>(
    db,
    `SELECT reason, at FROM email_suppressions WHERE sub_account_id = $1 AND account_id = $2 AND address = $3 AND cleared_at IS NULL AND (expires_at IS NULL OR expires_at > $4)
     ORDER BY at DESC`,
    [place.subAccountId, place.accountId, to, new Date(now)],
  );
  const bounce = own.find((s) => s.reason === 'bounce');
  if (bounce) return { status: 'blocked', reason: 'suppressed', detail: `Not sent: email to ${to} bounced on ${day(bounce.at)}. An Admin may clear the bounce in the suppression list.`, why: 'bounced' };
  const complaint = own.find((s) => s.reason === 'complaint');
  if (complaint) return { status: 'blocked', reason: 'suppressed', detail: `Not sent: ${to} marked an email from this business as spam on ${day(complaint.at)}.`, why: 'marked as spam' };
  if (purpose !== 'marketing') return null;
  const unsubscribed = own.find((s) => s.reason === 'unsubscribe');
  if (unsubscribed) return { status: 'blocked', reason: 'unsubscribed', detail: `Not sent: ${to} unsubscribed from this business's marketing email on ${day(unsubscribed.at)}.`, why: 'unsubscribed' };
  const prefs = await one<{ topics: string[] | null }>(db, 'SELECT topics FROM email_preferences WHERE sub_account_id = $1 AND account_id = $2 AND address = $3', [
    place.subAccountId,
    place.accountId,
    to,
  ]);
  if (prefs?.topics && (topic === null || !prefs.topics.includes(topic))) {
    return { status: 'blocked', reason: 'unsubscribed', detail: `Not sent: ${to} keeps only ${prefs.topics.length ? prefs.topics.join(', ') : 'no'} marketing topics from this business${topic ? `, not ${topic}` : ''}.`, why: 'unsubscribed from this topic' };
  }
  return null;
}

async function consentStop(context: ToolContext, contactId: string | null, to: string, purpose: string): Promise<Stop | null> {
  const result = await callTool(context, 'consent.check', { ...(contactId === null ? {} : { contactId }), destination: { email: to }, channel: 'email', purpose });
  if (!result.ok) {
    if (result.error.code === 'unknown_tool') {
      return { status: 'blocked', reason: 'consent', detail: 'Not sent: the consent check could not run, and email goes only after it allows it.', why: 'consent could not be checked' };
    }
    throw passUp(result);
  }
  const decision = result.data as { allowed: boolean; message?: string; fix?: string | null; refusal?: string | null };
  if (decision.allowed) return null;
  const words = [decision.message || 'Not sent: the consent check stopped it.', decision.fix ?? ''].filter(Boolean).join(' ');
  return { status: 'blocked', reason: decision.refusal === 'withdrawn' ? 'unsubscribed' : 'consent', detail: words, why: consentWhy(decision.refusal) };
}

export function consentWhy(refusal: string | null | undefined): string {
  return refusal === 'withdrawn' ? 'unsubscribed' : refusal === 'dnd' ? 'Do Not Disturb' : 'no consent to email';
}

const ADDRESSES = 'contacts.addresses.get';

const PERSONALIZE = 'links.personalize';
const BRAND_THEME = 'brands.theme.get';

async function personalized(context: ToolContext, words: string, contactId: string): Promise<string> {
  if (!words.includes('/go/')) return words;
  const result = await callTool(context, PERSONALIZE, { text: words, contactId });
  if (!result.ok) return words;
  const out = (result.data as { text?: unknown }).text;
  return typeof out === 'string' ? out : words;
}

async function holdsEmail(context: ToolContext, contactId: string, address: string): Promise<boolean> {
  const result = await callTool(context, ADDRESSES, { id: contactId }, `addresses:${contactId}`);
  if (!result.ok) {
    if (result.error.code === 'not_found') return false;
    throw passUp(result);
  }
  const contact = result.data as { email: string | null; emails: { value: string }[] };
  const wanted = address.trim().toLowerCase();
  return [contact.email, ...contact.emails.map((e) => e.value)].some((own) => own?.trim().toLowerCase() === wanted);
}

export interface GateInput {
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  contactId: string | null;
  purpose: string;
  topic: string | null;
  leaving?: boolean;
}

export interface Dropped {
  role: 'cc' | 'bcc';
  address: string;
  reason: BlockReason;
  why: string;
}

export interface Gate {
  stop: Stop | null;
  dropped: Dropped[];
}

function notSentOf(dropped: readonly Dropped[]): NotSentTo[] {
  return dropped.map((d) => ({ role: d.role, address: d.address, why: d.why }));
}

function withoutDropped(cc: readonly string[], bcc: readonly string[], dropped: readonly Dropped[]): { cc: string[]; bcc: string[] } {
  const gone = (role: Dropped['role'], address: string) => dropped.some((d) => d.role === role && d.address === address);
  return { cc: cc.filter((a) => !gone('cc', a)), bcc: bcc.filter((a) => !gone('bcc', a)) };
}

export async function sendGate(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, input: GateInput): Promise<Gate> {
  const now = deps.now();
  const copies = [...input.cc.map((a) => ['cc', a] as const), ...input.bcc.map((a) => ['bcc', a] as const)];
  const dropped: Dropped[] = [];
  const copyStop = (role: Dropped['role'], address: string, stop: Stop): Stop | null => {
    if (input.leaving === true) return { ...stop, detail: copyStopped(address, stop.why ?? stop.reason, role) };
    dropped.push({ role, address, reason: stop.reason, why: stop.why ?? stop.reason });
    return null;
  };
  for (const address of input.to) {
    const stop = await suppressionStop(db, place, address, input.purpose, input.topic, now);
    if (stop) return { stop, dropped };
  }
  for (const [role, address] of copies) {
    const found = await suppressionStop(db, place, address, input.purpose, input.topic, now);
    const stop = found && copyStop(role, address, found);
    if (stop) return { stop, dropped };
  }
  if (input.leaving === true) return { stop: null, dropped };
  const first = input.to[0];
  const contactId = input.contactId !== null && first !== undefined && (await holdsEmail(context, input.contactId, first)) ? input.contactId : null;
  for (const [index, address] of input.to.entries()) {
    const stop = await consentStop(context, index === 0 ? contactId : null, address, input.purpose);
    if (stop) return { stop, dropped };
  }
  for (const [role, address] of copies) {
    if (dropped.some((d) => d.role === role && d.address === address)) continue;
    const found = await consentStop(context, null, address, input.purpose);
    if (found) copyStop(role, address, found);
  }
  return { stop: null, dropped };
}

export function emailConsent(email: Pick<EmailRow, 'to_addresses' | 'contact_id' | 'purpose' | 'test'> & { cc_addresses: string[]; bcc_addresses: string[] | null }): DispatchConsent {
  if (email.test) return { none: "a test email goes only to the Sub-account's own Users" };
  const [first, ...others] = email.to_addresses;
  const alone = [...others, ...email.cc_addresses, ...(email.bcc_addresses ?? [])].map((address) => ({ destination: { email: address } }));
  const checks = first === undefined ? alone : [{ destination: { email: first }, ...(email.contact_id === null ? {} : { contactId: email.contact_id }) }, ...alone];
  return { channel: 'email', purpose: email.purpose, checks };
}

export function emailCharge(email: Pick<EmailRow, 'charged' | 'via' | 'to_addresses'> & { cc_addresses: string[]; bcc_addresses: string[] | null }): DispatchCharge {
  if (!email.charged) return { none: email.via === 'mailbox' ? 'an email through a connected mailbox costs nothing' : email.via === 'own-provider' ? "an email through the Account's own provider costs nothing" : 'the Wallet charges nothing for this email' };
  return { item: EMAIL_ITEM, units: Math.max(1, recipientsOf({ ...email, bcc_addresses: email.bcc_addresses ?? [] })) };
}

interface PostalAddress {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

async function footerAddress(context: ToolContext, place: Place): Promise<string | null> {
  const result = await callTool(context, 'sending-businesses.list', { limit: 200 });
  if (!result.ok) return null;
  const list = (result.data as { sendingBusinesses?: { subAccountIds?: string[]; name?: string; postalAddress?: PostalAddress | null }[] }).sendingBusinesses ?? [];
  const mine = list.find((b) => (b.subAccountIds ?? []).includes(place.subAccountId));
  const address = mine?.postalAddress;
  if (!address) return null;
  const town = [address.city, address.region, address.postalCode].filter((part): part is string => typeof part === 'string' && part.trim() !== '').join(' ');
  const parts = [mine.name, ...address.lines, town, address.country].filter((part): part is string => typeof part === 'string' && part.trim() !== '');
  return parts.join(', ');
}


export function trackedReplyTo(emailId: string, replyDomain: string): string {
  return `r-${emailId.replace(/-/g, '')}@${replyDomain}`;
}

export async function linkToken(db: ClientBase, deps: EmailDeps, claims: LinkClaims): Promise<string> {
  const token = signLink(deps.linkKey, claims);
  const expiry = linkExpiry(claims);
  await addPublicToken(db, { kind: LINK_TOKEN_KIND, value: claimsPart(token), ...(expiry === null ? {} : { expiresAt: new Date(expiry) }) });
  return token;
}

export function recipientOrigin(deps: EmailDeps, place: Place): Promise<string> {
  return linkOrigin(deps.linkHost, place, deps.zones.linkOrigin);
}

export async function marketingLinks(db: ClientBase, deps: EmailDeps, place: Place, emailId: string, to: string, address: string | null = null) {
  const claims = { accountId: place.accountId, subAccountId: place.subAccountId, address: to, emailId, at: deps.now() };
  const origin = await recipientOrigin(deps, place);
  const unsubscribe = linkUrl(origin, 'unsubscribe', await linkToken(db, deps, { ...claims, purpose: 'unsubscribe' }));
  const preferences = linkUrl(origin, 'preferences', await linkToken(db, deps, { ...claims, purpose: 'preferences' }));
  return {
    unsubscribe,
    preferences,
    headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    text: `\n\n--\n${address === null ? '' : `${address}\n`}Unsubscribe: ${unsubscribe}\nManage your email preferences: ${preferences}`,
    html: `<p style="font-family:Arial,sans-serif;font-size:12px;color:#6b7280">${address === null ? '' : `${escapeHtml(address)}<br>`}<a href="${unsubscribe}">Unsubscribe</a> &middot; <a href="${preferences}">Manage your email preferences</a></p>`,
  };
}

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

interface MailboxRow extends Row {
  owner_id: string;
  address: string;
  status: 'connected' | 'needs-reconnect' | 'disconnected';
  status_reason: string | null;
}

async function answeredThrough(db: ClientBase, place: Place, userId: string, ids: readonly string[]): Promise<{ mailboxId: string; address: string; thread: ReplyThread } | undefined> {
  const found = await rows<{ conversation_message_id: string; mailbox_id: string; address: string; provider_id: string; thread_id: string | null; rfc_message_id: string | null; references_ids: string[] }>(
    db,
    `SELECT mm.conversation_message_id, mm.mailbox_id, mb.address, mm.provider_id, mm.thread_id, mm.rfc_message_id, mm.references_ids
     FROM email_mailbox_mail mm JOIN email_mailboxes mb ON mb.sub_account_id = mm.sub_account_id AND mb.account_id = mm.account_id AND mb.id = mm.mailbox_id
     WHERE mm.sub_account_id = $1 AND mm.account_id = $2 AND mm.conversation_message_id = ANY ($3::uuid[]) AND mb.owner_id = $4 AND mb.status <> 'disconnected'`,
    [place.subAccountId, place.accountId, ids, userId],
  );
  for (const id of ids) {
    const m = found.find((f) => f.conversation_message_id === id);
    if (!m) continue;
    return {
      mailboxId: m.mailbox_id,
      address: m.address,
      thread: {
        providerId: m.provider_id,
        ...(m.thread_id ? { threadId: m.thread_id } : {}),
        ...(m.rfc_message_id ? { messageId: m.rfc_message_id } : {}),
        ...(m.references_ids.length ? { references: m.references_ids } : {}),
      },
    };
  }
  return undefined;
}

async function ownMailbox(db: ClientBase, place: Place, userId: string): Promise<{ address: string } | undefined> {
  return one<{ address: string }>(
    db,
    `SELECT address FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND owner_id = $3 AND status <> 'disconnected'
     ORDER BY (status = 'connected') DESC, connected_at DESC, id DESC LIMIT 1`,
    [place.subAccountId, place.accountId, userId],
  );
}

export function sendTool(deps: EmailDeps): AnyTool {
  return recordTool({
    name: 'email.send',
    title: 'Send an email',
    description:
      'Sends one email through our sending (or the caller\'s connected mailbox when "from" is its address), from a verified sender address; without "from", one-to-one email goes through the caller\'s own connected mailbox (the one the conversation\'s email came through, else their newest), else from their own default sender, else the Sub-account\'s. Suppression, unsubscribes, consent, a paused marketing stream and warm-up do not refuse the call: the email is recorded as "blocked" (never sent) or "held" (goes later), saying why. Marketing email carries a one-click unsubscribe and, in its footer, the business\'s postal address when it has one.',
    input: z.object({
      to: z.string(),
      contactId: Id.optional(),
      from: z.string().optional(),
      fromName: HeaderText.trim().min(1).optional(),
      replyTo: z.string().max(320).optional(),
      notice: z.object({ replyTo: z.string().max(320).optional() }).optional(),
      subject: HeaderText.min(1).optional(),
      html: z.string().optional(),
      text: z.string().optional(),
      templateId: Id.optional(),
      templateVersion: z.number().int().positive().optional(),
      previewText: z.string().max(500).optional(),
      values: TemplateValues.optional(),
      purpose: Purpose,
      topic: z.string().optional(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
      attachments: z.array(Attachment).optional(),
      messageId: Id.optional(),
      answers: z.array(Id).max(50).optional(),
      bulk: z.boolean().optional(),
      bulkJobId: internalField(Id, ['conversations.send']).optional(),
      unsubscribe: z.url().optional(),
      stillDue: internalField(z.object({ tool: z.enum(STILL_DUE_TOOLS), input: z.record(z.string(), z.unknown()) }), ['conversations.send']).optional(),
      scheduledAt: Instant.optional(),
      system: SystemEmail.optional(),
    }),
    output: EmailRecord,
    tables: ['email_messages'],
    actionClass: 'irreversible',
    principals: PRINCIPALS,
    consent: true,
    permission: { module: 'conversations', action: 'send' },
    includes: ['sending-businesses.list', EMAIL_TRACKING, SEND_LIMIT_CHECK, ADDRESSES, PERSONALIZE, BRAND_THEME],
    spends: {
      estimate: (input, price) => {
        const recipients = 1 + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0);
        return estimateAt(price, [[EMAIL_ITEM, recipients]], { amountMicros: EMAIL_GUIDE_MICROS * recipients, currency: 'USD', description: 'One email through our sending, per recipient' });
      },
      reserve: (input) => ({ item: EMAIL_ITEM, units: 1 + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) }),
      whenRefused: 'handler',
    },
    examples: [{ to: 'ada@example.com', subject: 'Your order', text: 'It is on its way.', purpose: 'informational:receipts' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      const to = addressAt('to', input.to);
      const cc = (input.cc ?? []).map((raw, i) => addressAt(`cc.${i}`, raw));
      const bcc = (input.bcc ?? []).map((raw, i) => addressAt(`bcc.${i}`, raw));
      if (1 + cc.length + bcc.length > MAX_RECIPIENTS) throw invalid(cc.length >= bcc.length ? 'cc' : 'bcc', `An email goes to at most ${MAX_RECIPIENTS} recipients, To, Cc and Bcc together; this one has ${1 + cc.length + bcc.length}.`);
      if ((input.purpose === 'marketing' || input.bulk === true) && cc.length + bcc.length > 0) {
        throw setupProblem(invalid(cc.length > 0 ? 'cc' : 'bcc', 'A marketing or bulk email goes to its one recipient alone: its unsubscribe link is theirs, so it takes no Cc or Bcc.'));
      }
      const contact = input.contactId === undefined ? null : await contactOf(context, input.contactId);
      if (input.contactId !== undefined && !contact) throw notFound();

      const userId = userOf(context);
      const answered = userId === null || !input.answers?.length ? undefined : await answeredThrough(db, place, userId, input.answers);
      const mine = input.from === undefined && answered === undefined && userId !== null && input.purpose === CONVERSATION_PURPOSE ? await ownMailbox(db, place, userId) : undefined;
      const chosen = input.from ?? answered?.address ?? mine?.address ?? (await defaultSender(db, place, userId))?.address;
      const neutral =
        chosen === undefined &&
        !(await one(db, "SELECT 1 FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND status = 'verified' LIMIT 1", [place.subAccountId, place.accountId]));
      if (chosen === undefined && !neutral) throw setupProblem(invalid('from', 'An email needs a verified sender address in "from", and this Sub-account has no default sender.'));
      const from = chosen === undefined ? neutralFrom(deps) : addressKey(chosen);
      if (neutral) await connectSending(db, place, deps);
      const mailbox =
        userId === null
          ? undefined
          : await one<MailboxRow>(db, "SELECT * FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND owner_id = $3 AND address = $4 AND status <> 'disconnected' ORDER BY connected_at DESC LIMIT 1", [
              place.subAccountId,
              place.accountId,
              userId,
              from,
            ]);
      let sender: SenderRow | undefined;
      let domain: DomainRow | undefined;
      if (mailbox) {
        if (mailbox.status !== 'connected') {
          throw setupProblem(invalid('from', `${from} needs to reconnect: ${mailbox.status_reason ?? 'the provider withdrew our access'}. Sign in to the mailbox again, or send through our sending from a verified sender address instead.`));
        }
      } else if (!neutral) {
        sender = await senderByAddress(db, place, from);
        if (!sender) throw setupProblem(invalid('from', `${chosen} is not one of this Sub-account's sending addresses.`));
        domain = await liveDomain(db, place, sender.domain_id);
        if (!canSend(domain)) throw setupProblem(invalid('from', `${from} is not a verified sender address yet: ${domain?.status_reason ?? 'its domain is not verified'}`));
      }
      const own = sender ? await ownProviderFor(context, sender.domain_id) : null;

      let html = input.html ?? null;
      let text = input.text ?? null;
      let subject = input.subject ?? null;
      if (input.templateId !== undefined) {
        const template = await liveTemplate(db, place, input.templateId);
        if (!template) throw notFound();
        const shown = atVersion(template, input.templateVersion);
        const rendered = await renderTemplate(context, db, place, shown, { contactId: input.contactId, values: input.values, previewText: input.previewText, device: 'desktop', mode: 'light' });
        if (!isPlain(shown.document)) html ??= rendered.html;
        text ??= rendered.text;
        subject ??= rendered.subject.trim() === '' ? null : rendered.subject;
      }
      if (subject === null) throw invalid('subject', 'An email needs a subject: give one, or a template that has one.');
      if (html === null && text === null) throw invalid('text', 'An email needs a body: give text, html or a template.');
      if (input.contactId !== undefined) {
        if (html !== null) html = await personalized(context, html, input.contactId);
        if (text !== null) text = await personalized(context, text, input.contactId);
      }
      text ??= html === null ? '' : htmlText(html);
      const attachments = input.attachments ?? [];
      const bytes = attachments.reduce((sum, a) => sum + Buffer.from(a.contentBase64, 'base64').length, 0);
      if (bytes > MAX_ATTACHMENT_BYTES) throw invalid('attachments', 'The attachments are over 25 MB together.');

      const ours = !mailbox && own === null;
      const held = context.reservation;
      if (ours && held?.status === 'refused' && input.bulk === true) {
        const capped = held.reason === 'daily_cap' || held.reason === 'monthly_cap';
        const checks = (await validationSettings(db, place, deps)).enabled ? ' It also pays for each address check before its email goes.' : '';
        throw new ToolError({ code: 'quota_exceeded', message: `${walletRefused(held.reason, null)}${checks}`, ...(capped ? { retryAfterSeconds: CAP_RETRY_SECONDS } : {}) });
      }
      let stop: Stop | null =
        ours && held?.status === 'refused'
          ? { status: 'blocked', reason: 'wallet-empty', detail: walletNotSent(held.reason), dueAt: null }
          : null;
      if (!stop && domain && input.purpose === 'marketing' && domain.marketing_paused_at !== null) stop = healthStop(domain);
      if (input.scheduledAt !== undefined && Date.parse(input.scheduledAt) <= now) throw invalid('scheduledAt', 'The time to send must be in the future.');
      const scheduled = input.scheduledAt !== undefined && (stop === null || stop.status === 'held') ? Date.parse(input.scheduledAt) : null;

      const ownReply = input.replyTo === undefined || mailbox ? null : await verifiedReplyTo(db, place, 'replyTo', input.replyTo);
      let validation: { result: string; checkedAt: string } | null = null;
      if (input.bulk === true && !stop) {
        const settings = await validationSettings(db, place, deps);
        if (settings.enabled) {
          const checked = await checkAddress(context, db, place, deps, to, settings.recheckAfterDays, new Date(now));
          if ('refused' in checked) {
            const capped = checked.refused.reason === 'daily_cap' || checked.refused.reason === 'monthly_cap';
            throw new ToolError({ code: 'quota_exceeded', message: `${walletRefused(checked.refused.reason, null)} It pays for each address check before its email goes.`, ...(capped ? { retryAfterSeconds: CAP_RETRY_SECONDS } : {}) });
          }
          validation = { result: checked.result, checkedAt: checked.checkedAt.toISOString() };
          if (checked.result === 'invalid' || (checked.result === 'risky' && settings.risky === 'skip')) {
            stop = {
              status: 'blocked',
              reason: 'invalid-address',
              detail: `Not sent: the address check found ${to} ${checked.result} (${checked.checkedAt.toISOString().slice(0, 10)}).`,
              dueAt: null,
            };
          }
        }
      }

      const id = uuidv7();
      let headers: Record<string, string> = {};
      const fromName = input.fromName ?? (mailbox ? null : await senderName(db, place, sender?.display_name));
      const asked = input.system !== undefined && input.templateId === undefined && systemAllowed(context) ? input.system : undefined;
      const system =
        asked?.action !== undefined && input.contactId !== undefined ? { ...asked, action: { ...asked.action, url: await personalized(context, asked.action.url, input.contactId) } } : asked;
      const footerLinks: { label: string; url: string }[] = [];
      let postal: string | null = null;
      if (input.purpose === 'marketing' || input.bulk === true) {
        postal = await footerAddress(context, place);
        const links = await marketingLinks(db, deps, place, id, to, postal);
        headers = links.headers;
        if (system) footerLinks.push({ label: 'Unsubscribe', url: links.unsubscribe }, { label: 'Manage your email preferences', url: links.preferences });
        else {
          text = `${text}${links.text}`;
          if (html !== null) html = html.includes('</body>') ? html.replace('</body>', `${links.html}</body>`) : `${html}${links.html}`;
        }
      } else if (input.unsubscribe !== undefined) {
        headers = { 'List-Unsubscribe': `<${input.unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
        if (system) footerLinks.push({ label: 'Unsubscribe', url: input.unsubscribe });
        else {
          text = `${text ?? ''}\n\n--\nUnsubscribe: ${input.unsubscribe}`;
          if (html !== null) {
            const footer = `<p style="font-family:Arial,sans-serif;font-size:12px;color:#6b7280"><a href="${escapeHtml(input.unsubscribe)}">Unsubscribe</a></p>`;
            html = html.includes('</body>') ? html.replace('</body>', `${footer}</body>`) : `${html}${footer}`;
          }
        }
      }
      if (system) {
        const business = fromName ?? (await subAccountName(db, place));
        const theme = await callTool(context, BRAND_THEME, {}, 'system-email-look');
        const colour = theme.ok ? (theme.data as { colours?: { primary?: string } }).colours?.primary : undefined;
        postal ??= await footerAddress(context, place);
        const framed = frameSystemEmail(system, { subject, html, text, purpose: input.purpose }, { business, ...(colour === undefined ? {} : { colour }), from: [postal ?? business], links: footerLinks });
        html = framed.html;
        text = framed.text;
      }
      if (!mailbox && (BY_MACHINE.has(context.tenant.principal.kind) || notByAPerson(context))) headers = { ...headers, ...AUTO_GENERATED };
      const country = contact?.address?.country.trim().toUpperCase() ?? '';
      const chosenTracking = mailbox ? { opens: false, clicks: false } : await trackingOf(context, input.purpose, [/^[A-Z]{2}$/.test(country) ? country : null, ...[...cc, ...bcc].map(() => null)]);
      const tracking = { opens: html === null ? false : chosenTracking.opens, clicks: system ? false : chosenTracking.clicks };
      const notice = context.tenant.principal.kind === 'system' ? input.notice : undefined;
      const about = notice?.replyTo === undefined ? null : normaliseEmail(notice.replyTo);
      const replyTo = mailbox
        ? null
        : notice !== undefined
          ? (about ?? ownReply ?? sender?.reply_to ?? null)
          : (ownReply ?? sender?.reply_to ?? (domain ? trackedReplyTo(id, domain.reply_domain) : neutral ? trackedReplyTo(id, deps.zones.neutralReplyDomain) : null));
      if (!stop && scheduled === null && domain && input.purpose === 'marketing') stop = await warmUpStop(db, place, domain, now);
      const email = await insertEmail(context, db, place, deps, {
        id,
        to: [to],
        cc,
        bcc,
        contactId: input.contactId ?? null,
        messageId: input.messageId ?? null,
        mailboxId: mailbox?.id ?? null,
        templateId: input.templateId ?? null,
        from,
        fromName,
        subject,
        html,
        text,
        attachments,
        headers,
        purpose: input.purpose,
        topic: input.topic ?? null,
        status: scheduled ? 'held' : (stop?.status ?? 'queued'),
        blockReason: scheduled ? null : (stop?.reason ?? null),
        statusDetail: scheduled ? `Scheduled for ${new Date(scheduled).toISOString()}; consent, suppression and warm-up are checked again when it goes.` : (stop?.detail ?? null),
        replyTo,
        via: mailbox ? 'mailbox' : own ? 'own-provider' : 'ours',
        ownProvider: own,
        test: false,
        dueAt: scheduled ? new Date(scheduled) : (stop?.dueAt ?? null),
        replyThread: mailbox && answered?.mailboxId === mailbox.id ? answered.thread : null,
        stillDue: input.stillDue ?? null,
        bulkJobId: input.bulk === true ? (input.bulkJobId ?? null) : null,
        validation,
        charged: ours,
        reservationId: ours && held?.status === 'reserved' ? held.id : null,
        tracking,
      });
      if (held?.status === 'reserved' && (!ours || email.status !== 'queued')) {
        recordUsage(context.activity, { key: `email:release:${id}`, item: EMAIL_ITEM, quantity: 0, reservationId: held.id });
      }
      return emailOut(email);
    },
  });
}

const MASKED = '••••';

export function retryTool(deps: EmailDeps): AnyTool {
  return recordTool({
    name: 'email.retry',
    title: 'Send again an email the Wallet stopped',
    description:
      "For Conversations' retry of a message only (conversations.messages.retry): the email of that message, which our sending recorded as not sent because the Wallet could not cover it (blocked, wallet-empty), goes through the send path again from its own record, with the whole email it was written with: the Wallet's hold per recipient, a paused marketing stream and warm-up, where an agent may send, the send gate (suppressions, unsubscribes, preferences, consent) and the dispatcher. The answer is the email as it now stands: queued, held for later, or blocked again saying why. One that went on already is answered as it is.",
    input: z.object({ messageId: Id }),
    output: EmailRecord,
    tables: ['email_messages'],
    actionClass: 'irreversible',
    undo: { none: 'An email that went cannot be taken back.' },
    principals: PRINCIPALS,
    consent: true,
    permission: { module: 'conversations', action: 'send' },
    nestedIn: ['conversations.messages.retry'],
    includes: [SEND_LIMIT_CHECK, ADDRESSES],
    spends: { estimate: (_input, price) => estimateAt(price, [[EMAIL_ITEM, 1]], { amountMicros: EMAIL_GUIDE_MICROS, currency: 'USD', description: 'One email through our sending, per recipient, held again' }) },
    examples: [{ messageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      const email = await one<EmailRow & { html: string | null; text: string | null; send_html: string | null; send_text: string | null }>(
        db,
        'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND message_id = $3 ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
        [place.subAccountId, place.accountId, input.messageId],
      );
      if (!email || !(await seesContact(context, db, place, email.contact_id))) throw notFound();
      if (email.status !== 'blocked') return kept(context, emailOut(email));
      if (email.block_reason !== 'wallet-empty') throw invalid('messageId', 'This email was stopped by something other than the Wallet, which sending it again does not fix; its status says why.');
      if (email.send_html === null && email.send_text === null && [email.html, email.text].some((part) => part?.includes(MASKED) === true)) {
        throw invalid('messageId', 'Its whole email was not kept, so its links would not open: send it as a new email.');
      }
      if ((email.send_html ?? email.html ?? '').trim() === '' && (email.send_text ?? email.text ?? '').trim() === '') throw invalid('messageId', 'Its text is no longer kept, so there is nothing to send again.');
      const bcc = (email as { bcc_addresses?: string[] | null }).bcc_addresses ?? [];

      const held = email.charged ? await context.reserve({ item: EMAIL_ITEM, units: Math.max(1, recipientsOf({ to_addresses: email.to_addresses, cc_addresses: email.cc_addresses, bcc_addresses: bcc })) }) : null;
      let stop: Stop | null = held?.status === 'refused' ? { status: 'blocked', reason: 'wallet-empty', detail: walletNotSent(held.reason), dueAt: null } : null;
      const sender = email.via === 'ours' ? await senderByAddress(db, place, email.from_address) : undefined;
      const domain = sender ? await liveDomain(db, place, sender.domain_id) : undefined;
      if (!stop && domain && email.purpose === 'marketing' && domain.marketing_paused_at !== null) stop = healthStop(domain);
      if (!stop && domain && email.purpose === 'marketing') stop = await warmUpStop(db, place, domain, now);
      const gate = await gateOf(context, db, place, deps, {
        status: stop?.status ?? 'queued',
        to: email.to_addresses,
        cc: email.cc_addresses,
        bcc,
        contactId: email.contact_id,
        purpose: email.purpose,
        topic: email.topic,
      });
      const final = gate.stop ?? stop;
      const copies = gate.stop === null ? withoutDropped(email.cc_addresses, bcc, gate.dropped) : { cc: email.cc_addresses, bcc };
      const notSentTo = [...(email.copies_not_sent ?? []), ...(gate.stop === null ? notSentOf(gate.dropped) : [])];
      const detail = final?.detail ?? null;
      const status: EmailRow['status'] = final?.status ?? 'queued';
      const dueAt = final?.dueAt ?? null;
      if (status === 'blocked' && final?.reason === email.block_reason && final.detail === email.status_detail) return kept(context, emailOut(email));
      if (held?.status === 'reserved' && status !== 'queued') {
        recordUsage(context.activity, { key: `email:release:${email.id}:${held.id}`, item: EMAIL_ITEM, quantity: 0, reservationId: held.id });
      }
      const forgets = status === 'blocked' && final?.reason !== 'wallet-empty';
      await db.query(
        `UPDATE email_messages SET status = $4, block_reason = $5, status_detail = $6, due_at = $7,
           send_html = CASE WHEN $8 THEN NULL ELSE send_html END, send_text = CASE WHEN $8 THEN NULL ELSE send_text END, cc_addresses = $9, bcc_addresses = $10,
           copies_not_sent = $11::jsonb, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, email.id, status, final?.reason ?? null, detail, dueAt, forgets, copies.cc, copies.bcc, JSON.stringify(notSentTo)],
      );
      const after = (await loadRow(db, place, EMAIL_KIND, email.id)) as EmailRow | undefined;
      if (!after) throw new Error(`the email ${email.id} is gone`);
      logChange(context, EMAIL_KIND, email, after);
      if (status === 'queued' || (status === 'held' && dueAt !== null)) {
        await queueEmail(context, db, deps, {
          id: email.id,
          status,
          dueAt,
          via: email.via,
          ownProvider: email.own_provider,
          purpose: email.purpose,
          reservationId: held?.status === 'reserved' ? held.id : null,
          contactId: email.contact_id,
        });
      }
      return emailOut(after);
    },
  });
}

export const CANCELLED_DETAIL = 'Not sent: its send was cancelled before it went.';

export function bulkCancelTool(): AnyTool {
  return recordTool({
    name: 'email.bulk.cancel',
    title: "Cancel a bulk send's emails not yet gone",
    description:
      "For an email Campaign's cancel (email-campaigns.cancel) and a bulk send's (conversations.bulk.cancel, inside records.bulk.cancel) only: the emails of its bulk sends (records.bulk.start's jobs) that have not left, queued, held for a later day while a domain warms up, scheduled, or held until sending resumes or a person approves, are cancelled, so none of them goes. Emails already sent stay sent. Answers how many were cancelled, and the conversation messages of those that were.",
    input: z.object({ bulkJobIds: z.array(Id).min(1).max(50) }),
    output: z.object({ cancelled: z.number().int(), messageIds: z.array(Id) }),
    tables: ['email_messages'],
    actionClass: 'irreversible',
    undo: { none: 'A cancelled email is not sent; send the Campaign again as a copy to reach its readers.' },
    permission: { module: 'email', action: 'send' },
    nestedIn: ['email-campaigns.cancel', 'conversations.bulk.cancel'],
    examples: [{ bulkJobIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const waiting = await rows<Row>(
        db,
        `SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND bulk_job_id = ANY ($3::uuid[])
            AND status IN ('queued', 'held') AND sent_at IS NULL ORDER BY id FOR UPDATE`,
        [place.subAccountId, place.accountId, input.bulkJobIds],
      );
      const queued = waiting.filter((e) => e['status'] === 'queued' || e['due_at'] !== null);
      const notTaken = new Set(await withdrawSends(db, 'email', queued.map((e) => e.id)));
      const stoppable = waiting.filter((e) => notTaken.has(e.id) || (e['status'] === 'held' && e['due_at'] === null));
      if (stoppable.length === 0) return kept(context, { cancelled: 0, messageIds: [] });
      const after = await rows<Row>(
        db,
        `UPDATE email_messages SET status = 'failed', status_detail = $4, block_reason = NULL, due_at = NULL, send_html = NULL, send_text = NULL, version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) RETURNING *`,
        [place.subAccountId, place.accountId, stoppable.map((e) => e.id), CANCELLED_DETAIL],
      );
      const before = new Map(stoppable.map((e) => [e.id, e]));
      for (const row of after) {
        const was = before.get(row.id);
        if (was) logChange(context, EMAIL_KIND, was, row);
      }
      return { cancelled: after.length, messageIds: after.flatMap((row) => (typeof row['message_id'] === 'string' ? [row['message_id']] : [])) };
    },
  });
}
