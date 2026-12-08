// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { reportSenderPaused } from '@mados/engine';
import { dbOf, invalid, notFound, one, placeOf, type Place, recordTool, rows } from '@mados/record-core';
import { ToolError, hmacIngress, maskAppLinks, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { AUTO_GENERATED, normaliseEmail } from '@mados/shared';
import { marketingPaused } from '../attention.ts';
import { callTool, passUp, takeEmailMessage } from '../common.ts';
import { parseMailboxNotice, parseNotice, type InboundMail, type Notice } from '../notices.ts';
import { DOMAIN, EMAIL as EMAIL_KIND, loadRow, logChange, SUPPRESSION } from '../objects.ts';
import { neutralFrom, type EmailDeps } from '../providers.ts';
import { syncMailbox } from '../sync.ts';
import { Suppression } from '../schemas.ts';
import { LIMITS } from './log.ts';
import { insertEmail, type EmailRow } from './sending.ts';

const PLATFORM_SUPPRESSION_MS = 365 * 86_400_000;
const SCANNER_MS = 2_000;
const WEEK = 7 * 86_400_000;

const Input = z.object({
  provider: z.string().min(1),
  connection: z.string().min(1),
  payload: z.string().min(2),
  signature: z.string().min(1).optional(),
});

const Output = z.object({
  eventId: z.string(),
  type: z.enum(['sent', 'delivered', 'deferred', 'bounced', 'complained', 'opened', 'clicked', 'received']),
  applied: z.boolean(),
  emailId: z.uuid().nullable(),
  messageId: z.uuid().nullable(),
  suppression: Suppression.nullable(),
  healthPaused: z.boolean(),
});
type Out = z.input<typeof Output>;

function trackedEmailId(address: string): string | null {
  const match = /^r-([0-9a-f]{32})@/i.exec(address);
  const hex = match?.[1]?.toLowerCase();
  return hex ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null;
}

export function affected(email: Pick<EmailRow, 'to_addresses' | 'cc_addresses' | 'bcc_addresses'>, named: readonly string[] | null): string[] {
  const all = [...new Set([...email.to_addresses, ...email.cc_addresses, ...email.bcc_addresses])];
  if (named === null) return all.length === 1 ? all : [];
  const wanted = new Set(named.map((raw) => normaliseEmail(raw)).filter((a): a is string => a !== null));
  return all.filter((address) => wanted.has(address));
}

const SOFT_IN_A_ROW = 3;
const SOFT_SPAN_MS = 7 * 24 * 3_600_000;

async function keepsBouncingSoftly(db: ClientBase, place: Place, address: string): Promise<boolean> {
  const found = await rows<{ email_id: string; type: string; bounce_kind: string | null; at: Date }>(
    db,
    `SELECT e.email_id, e.type, e.bounce_kind, e.at FROM email_events e
       JOIN email_messages m ON m.sub_account_id = e.sub_account_id AND m.account_id = e.account_id AND m.id = e.email_id
      WHERE e.sub_account_id = $1 AND e.account_id = $2 AND m.to_addresses @> ARRAY[$3]::text[] AND NOT m.test AND e.type IN ('delivered', 'bounced')
        AND e.at > coalesce((SELECT max(s.cleared_at) FROM email_suppressions s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.address = $3 AND s.reason = 'bounce'), '-infinity')
      ORDER BY e.at DESC, e.id DESC LIMIT 100`,
    [place.subAccountId, place.accountId, address],
  );
  const emails = new Set<string>();
  let earliest: Date | null = null;
  let latest: Date | null = null;
  for (const e of found) {
    if (e.type === 'delivered' || e.bounce_kind !== 'temporary') break;
    emails.add(e.email_id);
    latest ??= e.at;
    earliest = e.at;
  }
  if (emails.size >= SOFT_IN_A_ROW) return true;
  return emails.size >= 2 && earliest !== null && latest !== null && latest.getTime() - earliest.getTime() >= SOFT_SPAN_MS;
}

async function suppress(context: ToolContext, db: ClientBase, place: Place, email: EmailRow, notice: Notice, now: Date, consent: boolean) {
  const kind = notice.bounce;
  const complaint = notice.type === 'complained';
  if (!complaint && kind === null) return null;
  const soft = !complaint && kind === 'temporary';
  if (soft && email.test) return null;
  const platform = kind === 'mailbox-does-not-exist';
  let first: z.input<typeof Suppression> | null = null;
  for (const address of affected(email, notice.recipients)) {
    if (soft) {
      const held = await one(db, "SELECT 1 FROM email_suppressions WHERE sub_account_id = $1 AND account_id = $2 AND address = $3 AND reason = 'bounce' AND cleared_at IS NULL LIMIT 1", [place.subAccountId, place.accountId, address]);
      if (held || !(await keepsBouncingSoftly(db, place, address))) continue;
    }
    const id = uuidv7();
    await db.query(
      `INSERT INTO email_suppressions (sub_account_id, account_id, id, address, scope, reason, bounce_kind, email_id, at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [place.subAccountId, place.accountId, id, address, platform ? 'platform' : 'sending-business', complaint ? 'complaint' : 'bounce', complaint ? null : kind, email.id, now, platform ? new Date(now.getTime() + PLATFORM_SUPPRESSION_MS) : null],
    );
    const row = await loadRow(db, place, SUPPRESSION, id);
    if (!row) continue;
    logChange(context, SUPPRESSION, null, row);
    if (complaint && consent) {
      const result = await callTool(context, 'consent.withdraw', { destination: { email: address }, kind: 'opt-out', channel: 'email', purpose: 'marketing', method: 'complaint' });
      if (!result.ok && result.error.code !== 'unknown_tool') throw passUp(result);
    }
    const at = row['at'] as Date;
    const expires = row['expires_at'] as Date | null;
    first ??= {
      id,
      address,
      scope: platform ? ('platform' as const) : ('sending-business' as const),
      reason: complaint ? ('complaint' as const) : ('bounce' as const),
      bounceKind: complaint ? null : kind,
      at: at.toISOString(),
      expiresAt: expires?.toISOString() ?? null,
      expired: false,
      clearable: !complaint && !platform,
      clearedAt: null,
    };
  }
  return first;
}

async function checkHealth(context: ToolContext, db: ClientBase, place: Place, email: EmailRow, now: Date): Promise<boolean> {
  const domain = await one<{ id: string; domain: string; marketing_paused_at: Date | null }>(
    db,
    `SELECT d.id, d.domain, d.marketing_paused_at FROM email_senders s JOIN email_domains d ON d.sub_account_id = s.sub_account_id AND d.account_id = s.account_id AND d.id = s.domain_id
     WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.address = $3 AND d.deleted_at IS NULL ORDER BY s.deleted_at NULLS FIRST LIMIT 1`,
    [place.subAccountId, place.accountId, email.from_address],
  );
  if (!domain || domain.marketing_paused_at !== null) return false;
  const counts = await one<{ sent: string; bounced: string; complained: string }>(
    db,
    `SELECT count(*) FILTER (WHERE m.status IN ('sent', 'delivered', 'bounced', 'complained')) AS sent,
            count(*) FILTER (WHERE m.status = 'bounced' AND coalesce(m.bounce->>'kind', '') <> 'temporary') AS bounced,
            count(*) FILTER (WHERE m.status = 'complained') AS complained
     FROM email_messages m
     WHERE m.sub_account_id = $1 AND m.account_id = $2 AND NOT m.test AND m.via = 'ours' AND m.created_at >= $4
       AND m.from_address IN (SELECT address FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND domain_id = $3)`,
    [place.subAccountId, place.accountId, domain.id, new Date(now.getTime() - WEEK)],
  );
  const sent = Number(counts?.sent ?? 0);
  if (sent === 0) return false;
  const complaintRate = Number(counts?.complained ?? 0) / sent;
  const bounceRate = Number(counts?.bounced ?? 0) / sent;
  let reason: string | null = null;
  if (complaintRate > LIMITS.complaintRate) reason = `The complaint rate is ${(complaintRate * 100).toFixed(2)}%, over its limit of ${LIMITS.complaintRate * 100}%.`;
  else if (bounceRate > LIMITS.bounceRate) reason = `The bounce rate is ${(bounceRate * 100).toFixed(2)}%, over its limit of ${LIMITS.bounceRate * 100}%.`;
  if (reason === null) return false;
  const before = await loadRow(db, place, DOMAIN, domain.id, { lock: true });
  await db.query('UPDATE email_domains SET marketing_paused_at = $4, paused_reason = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    domain.id,
    now,
    reason,
  ]);
  const after = await loadRow(db, place, DOMAIN, domain.id);
  if (before && after) logChange(context, DOMAIN, before, after);
  marketingPaused(context, domain, reason);
  await reportSenderPaused(db, { channel: 'email', senderId: domain.id, status: reason });
  return true;
}

const messageStatusOf = (notice: Notice): 'delivered' | 'failed' | 'complained' | null =>
  notice.type === 'delivered' ? 'delivered' : notice.type === 'bounced' && notice.bounce !== 'temporary' ? 'failed' : notice.type === 'complained' ? 'complained' : null;

async function reportToMessage(context: ToolContext, email: EmailRow, notice: Notice): Promise<void> {
  if (email.message_id === null) return;
  const status = messageStatusOf(notice);
  if (status === null) return;
  const result = await callTool(context, 'conversations.status.report', { messageId: email.message_id, status, ...(status === 'failed' && notice.bounce ? { reason: notice.bounce } : {}) });
  if (!result.ok && result.error.code !== 'unknown_tool' && result.error.code !== 'not_found') throw passUp(result);
}

async function applyReport(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, notice: Notice): Promise<Out> {
  const out: Out = { eventId: notice.id, type: notice.type, applied: false, emailId: null, messageId: null, suppression: null, healthPaused: false };
  const byProvider = 'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND provider_id = $3';
  if (notice.providerId !== null && messageStatusOf(notice) !== null) {
    const seen = await one<EmailRow>(db, byProvider, [place.subAccountId, place.accountId, notice.providerId]);
    await takeEmailMessage(context, seen?.message_id ?? null, 'provider');
  }
  const email = notice.providerId === null ? undefined : await one<EmailRow>(db, `${byProvider} FOR UPDATE`, [place.subAccountId, place.accountId, notice.providerId]);
  if (!email) throw notFound();
  out.emailId = email.id;
  out.messageId = email.message_id;
  const at = notice.at !== null && !Number.isNaN(Date.parse(notice.at)) ? new Date(notice.at) : new Date(context.now());
  const automated =
    notice.type === 'opened' || notice.type === 'clicked'
      ? (notice.automated ?? (email.delivered_at !== null && at.getTime() - email.delivered_at.getTime() < SCANNER_MS))
      : false;
  const inserted = await one<{ id: string }>(
    db,
    `INSERT INTO email_events (sub_account_id, account_id, id, email_id, type, at, automated, bounce_kind, url, provider_event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING RETURNING id`,
    [place.subAccountId, place.accountId, uuidv7(), email.id, notice.type, at, automated, notice.bounce, notice.url === null ? null : maskAppLinks(notice.url), notice.id],
  );
  if (!inserted) {
    context.activity.keep();
    return out;
  }
  out.applied = true;
  const copiesBounced = notice.type === 'bounced' && notice.bounce !== 'temporary' && notice.recipients !== null ? affected(email, notice.recipients) : [];
  const copiesOnly = copiesBounced.length > 0 && copiesBounced.every((address) => !email.to_addresses.includes(address));
  const sets: Record<string, unknown> = {};
  if (notice.type === 'delivered') Object.assign(sets, { status: email.status === 'bounced' || email.status === 'complained' ? email.status : 'delivered', delivered_at: email.delivered_at ?? at });
  if (notice.type === 'bounced' && copiesOnly) sets['status_detail'] = `A copy to ${copiesBounced.join(', ')} bounced (${notice.bounce ?? 'permanent-other'}).`;
  else if (notice.type === 'bounced') Object.assign(sets, notice.bounce === 'temporary' ? { bounce: { kind: 'temporary', at: at.toISOString() } } : { status: 'bounced', bounce: { kind: notice.bounce, at: at.toISOString() } });
  if (notice.type === 'complained') sets['status'] = 'complained';
  if (notice.type === 'opened' && !automated && email.opened_at === null) sets['opened_at'] = at;
  if (notice.type === 'clicked' && !automated && email.clicked_at === null) sets['clicked_at'] = at;
  if (notice.type === 'deferred' && email.status === 'queued') sets['status'] = 'sent';
  const columns = Object.keys(sets);
  if (columns.length) {
    await db.query(
      `UPDATE email_messages SET ${columns.map((c, i) => `${c} = $${i + 4}`).join(', ')}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
      [place.subAccountId, place.accountId, email.id, ...columns.map((c) => (c === 'bounce' ? JSON.stringify(sets[c]) : sets[c]))],
    );
    const after = await loadRow(db, place, EMAIL_KIND, email.id);
    if (after) logChange(context, EMAIL_KIND, email, after);
  }
  out.suppression = await suppress(context, db, place, email, notice, at, deps.consent);
  if (!email.test && (notice.type === 'bounced' || notice.type === 'complained')) out.healthPaused = await checkHealth(context, db, place, email, at);
  if (!copiesOnly) await reportToMessage(context, email, notice);
  const forWorkflows: Record<string, string> = { delivered: 'email.delivered', opened: 'email.opened', clicked: 'email.clicked' };
  const type = forWorkflows[notice.type];
  if (type && !email.test && !automated) {
    const templateId = typeof email['template_id'] === 'string' ? email['template_id'] : null;
    const link = notice.type === 'clicked' && notice.url ? await linkNames(db, place, templateId, notice.url) : null;
    context.activity.event({
      type,
      schemaVersion: 1,
      data: {
        emailId: email.id,
        contactId: email.contact_id,
        messageId: email.message_id,
        templateId,
        to: email.to_addresses,
        at: at.toISOString(),
        human: true,
        ...(notice.url ? { url: maskAppLinks(notice.url) } : {}),
        ...(link ? { link } : {}),
      },
    });
  } else {
    context.activity.event({
      type: 'email-events.recorded',
      schemaVersion: 1,
      data: { eventId: notice.id, emailId: email.id, type: notice.type, automated, contactId: copiesOnly ? null : email.contact_id, messageId: email.message_id, test: email.test, bounce: notice.bounce },
    });
  }
  return out;
}

async function applySent(context: ToolContext, db: ClientBase, place: Place, notice: Notice): Promise<Out> {
  const out: Out = { eventId: notice.id, type: 'sent', applied: false, emailId: null, messageId: null, suppression: null, healthPaused: false };
  const parsed = z.uuid().safeParse(notice.ref);
  if (notice.providerId === null || !parsed.success) throw invalid('payload', 'The send notice names no email.');
  const email = await one<EmailRow>(db, 'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, parsed.data]);
  if (!email) throw notFound();
  out.emailId = email.id;
  out.messageId = email.message_id;
  if (email.provider_id !== null) {
    context.activity.keep();
    return out;
  }
  await db.query('UPDATE email_messages SET provider_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, email.id, notice.providerId]);
  const after = await loadRow(db, place, EMAIL_KIND, email.id);
  if (after) logChange(context, EMAIL_KIND, email, after);
  context.activity.event({ type: 'email-events.recorded', schemaVersion: 1, data: { eventId: notice.id, emailId: email.id, type: 'sent', automated: false } });
  out.applied = true;
  return out;
}

async function linkNames(db: ClientBase, place: Place, templateId: string | null, url: string): Promise<string[]> {
  const names = [url];
  if (templateId === null) return names;
  const template = await one<{ document: unknown }>(db, 'SELECT document FROM email_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, templateId]);
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node === null || typeof node !== 'object') return;
    const props = (node as { props?: Record<string, unknown> }).props;
    if (props && props['href'] === url) for (const key of ['label', 'text', 'name']) if (typeof props[key] === 'string') names.push(props[key]);
    for (const value of Object.values(node)) if (value !== null && typeof value === 'object') visit(value);
  };
  visit(template?.document ?? []);
  return [...new Set(names)];
}

async function applyReceived(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, notice: Notice, mail: InboundMail, raw: string): Promise<Out> {
  const out: Out = { eventId: notice.id, type: 'received', applied: false, emailId: null, messageId: null, suppression: null, healthPaused: false };
  const domains = await rows<{ reply_domain: string }>(db, "SELECT reply_domain FROM email_domains WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND status = 'verified'", [
    place.subAccountId,
    place.accountId,
  ]);
  const own = new Set(domains.map((d) => d.reply_domain));
  let to: string | undefined;
  let answers: EmailRow | undefined;
  for (const address of mail.to) {
    const domain = address.slice(address.lastIndexOf('@') + 1);
    if (!own.has(domain) && domain !== deps.zones.neutralReplyDomain) continue;
    const trackedId = trackedEmailId(address);
    const found = trackedId === null ? undefined : await one<EmailRow>(db, 'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, trackedId]);
    if (!own.has(domain) && !found) continue;
    to = address;
    answers = found;
    break;
  }
  if (!to) throw notFound();
  if (mail.spam) {
    context.activity.event({ type: 'email-events.dropped', schemaVersion: 1, data: { eventId: notice.id, reason: 'spam' } });
    return out;
  }
  if (deps.rawStore) {
    try {
      await deps.rawStore.put({ key: `inbound/${place.subAccountId}/${notice.id}`, body: raw, contentType: 'application/json' });
    } catch {
      throw new ToolError({ code: 'quota_exceeded', message: 'The mail could not be kept safely yet, so it was not accepted: send it again shortly.', retryAfterSeconds: 30 });
    }
  }
  out.emailId = answers?.id ?? null;
  const clean = mail.attachments.filter((a) => !a.infected).map(({ fileName, contentType, contentBase64 }) => ({ fileName, contentType, contentBase64 }));
  const shown = mail.attachments.map(({ fileName, contentType, contentBase64, infected }) => ({ fileName, contentType, contentBase64, ...(infected ? { blocked: true } : {}) }));
  const added = await callTool(context, 'conversations.inbound.add', {
    channel: 'email',
    from: mail.from,
    to: mail.to,
    ...(mail.cc.length ? { cc: mail.cc } : {}),
    subject: mail.subject,
    ...(mail.html === null ? {} : { html: mail.html }),
    body: mail.text,
    externalId: notice.id,
    ...(answers?.message_id ? { inReplyToMessageId: answers.message_id } : {}),
    ...(shown.length ? { attachments: shown } : {}),
    ...(mail.authentication === null ? {} : { authentication: mail.authentication }),
    ...(mail.automated ? { automated: true } : {}),
    ...(answers !== undefined && answers.contact_id === null && answers.message_id === null ? { knownOnly: true } : {}),
  });
  if (added.ok) out.messageId = (added.data as { id?: string }).id ?? null;
  else if (added.error.code !== 'unknown_tool' && added.error.code !== 'not_found') throw passUp(added);
  out.applied = true;
  const copy = await one<{ forward_copy_to: string | null }>(db, 'SELECT forward_copy_to FROM email_reply_settings WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  if (copy?.forward_copy_to) {
    await insertEmail(context, db, place, deps, {
      to: [copy.forward_copy_to],
      cc: [],
      contactId: null,
      messageId: null,
      mailboxId: null,
      templateId: null,
      from: neutralFrom(deps),
      fromName: mail.from,
      subject: `Fwd: ${mail.subject}`,
      html: mail.html,
      text: `From ${mail.from} to ${to}:\n\n${mail.text}`,
      attachments: clean,
      headers: { ...AUTO_GENERATED },
      purpose: 'informational:reply-copy',
      topic: null,
      status: 'queued',
      blockReason: null,
      statusDetail: null,
      replyTo: mail.from,
      via: 'ours',
      test: false,
      dueAt: null,
    });
  }
  if (!mail.automated) context.activity.event({ type: 'email.received', schemaVersion: 1, data: { to, from: mail.from, subject: mail.subject, text: mail.text, emailId: out.emailId, messageId: out.messageId } });
  return out;
}

export const RECEIVED_PACE = { key: 'received', calls: 30, seconds: 1 } as const;

export function eventsTool(deps: EmailDeps): AnyTool {
  return recordTool({
    name: 'email.events.receive',
    title: 'Receive a provider notification',
    description:
      "Takes our sending provider's signed notifications: delivery reports on emails we sent (delivered, deferred, bounced, complained, opened, clicked) and mail arriving at a reply domain; and the mail-sync service's notice that a connected mailbox has changes, whose new inbox and sent mail with Contacts it then adds to their conversations. Trusted only through its signature, with the secret of the provider connection it names; each event applies once.",
    input: Input,
    output: Output,
    tables: ['email_messages', 'email_events', 'email_suppressions', 'email_domains', 'email_mailboxes', 'email_mailbox_mail'],
    actionClass: 'irreversible',
    principals: ['provider'],
    permission: { module: 'email', action: 'create' },
    ingress: hmacIngress<z.output<typeof Input>, z.output<typeof Output>>({
      find: (provider, ref) => deps.findConnection(provider, ref),
      connection: (input) => ({ provider: input.provider, ref: input.connection }),
      accepts: (provider) => provider === deps.sending?.name || provider === deps.mailboxes?.name,
      signed: (input) => input.payload,
      signature: (input, request) => input.signature ?? request.headers['x-signature'] ?? null,
      eventId: (signed) => parseNotice(signed)?.id ?? parseMailboxNotice(signed)?.id ?? null,
      replayed: (saved) => ({ ...saved, applied: false }),
      quota: (_input, signed) => (parseNotice(signed)?.type === 'received' ? RECEIVED_PACE : null),
    }),
    examples: [{ provider: 'ses', connection: 'ses:example', payload: '{"id":"evt_1","type":"delivered","providerId":"email_1"}', signature: '00' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (deps.mailboxes?.name !== undefined && input.provider === deps.mailboxes.name) {
        const changed = parseMailboxNotice(input.payload);
        if (!changed) throw invalid('payload', 'The mailbox notice could not be read.');
        const synced = await syncMailbox(context, db, place, deps, input.connection);
        return { eventId: changed.id, type: 'received' as const, applied: synced.applied, emailId: null, messageId: synced.messageId, suppression: null, healthPaused: false };
      }
      const notice = parseNotice(input.payload);
      if (!notice) throw invalid('payload', 'The notification could not be read.');
      if (notice.type === 'sent') return applySent(context, db, place, notice);
      if (notice.type === 'received') {
        if (!notice.mail) throw invalid('payload', 'The received mail names no sender or recipient.');
        return applyReceived(context, db, place, deps, notice, notice.mail, input.payload);
      }
      return applyReport(context, db, place, deps, notice);
    },
  });
}
