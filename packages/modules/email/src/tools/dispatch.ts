// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DispatchPrepared, DispatchRef, DispatchSettlement, type DispatchMessage } from '@mados/engine';
import { EXAMPLE_ID, dbOf, one, placeOf, recordTool, type Place } from '@mados/record-core';
import { recordUsage, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { STILL_DUE_TOOLS, copyStopped, isWalletRefusal, normaliseEmail, stillDueStop, walletNotSent, type CopyRole, type StillDue } from '@mados/shared';
import { callTool, passUp, takeEmailMessage } from '../common.ts';
import { EMAIL as EMAIL_KIND, loadRow, logChange } from '../objects.ts';
import type { EmailDeps } from '../providers.ts';
import type { BlockReason } from '../schemas.ts';
import { mailboxWaits } from '../sync.ts';
import { canSend, domainByName, warmUpWait } from './domains.ts';
import { CANCELLED_DETAIL, EMAIL_ITEM, consentWhy, dispatchChannel, emailCharge, emailConsent, recipientsOf, sendGate, type EmailRow } from './sending.ts';
import { isTimeZone, shutUntil } from '@mados/shared/local-time';

const BULK_SENDING = 'records.bulk.sending';
const NO_QUIET: ReadonlySet<string> = new Set();

const TAKEN_BACK = "This mailbox's sign-in was taken back, so nothing can be sent from it; sign in again to reconnect it.";

const BLOCK_REASONS = new Set<string>(['consent', 'unsubscribed', 'suppressed', 'wallet-empty', 'invalid-address', 'health-paused', 'warm-up']);

function gateReason(code: string | undefined): string {
  if (code === undefined) return '';
  if (code === 'withdrawn') return 'unsubscribed';
  if (code === 'wallet-empty' || isWalletRefusal(code)) return 'wallet-empty';
  return 'consent';
}

function copyConsentStop(email: Pick<EmailRow, 'to_addresses' | 'cc_addresses' | 'bcc_addresses'>, input: z.output<typeof DispatchSettlement>): string | null {
  const named = input.destination !== undefined && 'email' in input.destination ? input.destination.email : null;
  if (named === null || input.code === undefined || input.code === 'consent-unchecked' || isWalletRefusal(input.code) || input.code === 'wallet-empty') return null;
  const address = normaliseEmail(named) ?? named;
  const same = (a: string) => (normaliseEmail(a) ?? a) === address;
  if (email.to_addresses.some(same)) return null;
  const role: CopyRole | null = email.cc_addresses.some(same) ? 'cc' : (email.bcc_addresses ?? []).some(same) ? 'bcc' : null;
  return role === null ? null : copyStopped(address, consentWhy(input.code), role);
}

async function signInTakenBack(context: ToolContext, db: ClientBase, place: Place, mailboxId: string): Promise<void> {
  const box = await one<{ id: string; address: string; provider: string }>(
    db,
    "SELECT id, address, provider FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'connected' FOR UPDATE",
    [place.subAccountId, place.accountId, mailboxId],
  );
  if (box) await mailboxWaits(context, db, place, box, TAKEN_BACK);
}

export function dispatchTools(deps: EmailDeps): AnyTool[] {
  const prepare = recordTool({
    name: 'email.dispatch.prepare',
    title: 'Prepare a queued email to go',
    description:
      "For the dispatcher only: a queued email as it leaves for its provider. Suppressions, unsubscribes and a paused marketing stream are checked again now, a bulk send's email waits for the next opening of its send's window where its recipient is, and the answer names whose consent the send gate checks (every recipient, the first with the email's Contact) and what the Wallet holds (each recipient through our sending); an email stopped, or one no longer queued, says so instead.",
    input: DispatchRef,
    output: DispatchPrepared,
    tables: [],
    actionClass: 'read',
    permission: { module: 'conversations', action: 'send' },
    principals: ['system'],
    platformCalls: [...STILL_DUE_TOOLS, BULK_SENDING],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const email = ((await loadRow(db, place, EMAIL_KIND, input.id)) ?? null) as EmailRow | null;
      if (!email) return { dispatch: { gone: { reason: 'The email is gone.' } } };
      if (email.status !== 'queued' && email.status !== 'held') return { dispatch: { gone: { reason: `The email is ${email.status}.` } } };
      const to = email.to_addresses[0];
      if (to === undefined) return { dispatch: { stop: { status: 'failed', reason: 'Not sent: the email names no one to send it to.' } } };
      const notDue = await stillDueStop((email as EmailRow & { still_due?: StillDue | null }).still_due ?? null, (tool, ask) => callTool(context, tool, ask));
      if (notDue !== null) return { dispatch: { stop: { status: 'cancelled', reason: notDue } } };
      const bulkJobId = (email as EmailRow & { bulk_job_id?: string | null }).bulk_job_id ?? null;
      if (bulkJobId !== null && email.contact_id !== null) {
        const read = await callTool(context, BULK_SENDING, { jobId: bulkJobId, recordId: email.contact_id });
        const job = read.ok ? (read.data as { status: string | null; zone: string | null; hours: { opens: string; closes: string; days: number[] } | null }) : null;
        if (job?.status === 'cancelled') return { dispatch: { stop: { status: 'cancelled', reason: CANCELLED_DETAIL } } };
        if (job?.hours && job.zone !== null && isTimeZone(job.zone)) {
          const opens = shutUntil({ opens: job.hours.opens, closes: job.hours.closes }, NO_QUIET, job.zone, deps.now(), new Set(job.hours.days));
          if (opens !== null) return { dispatch: { later: { at: new Date(opens).toISOString(), reason: 'Held: outside the hours its send goes in; it goes at their next opening.' } } };
        }
      }
      const own = email.via !== 'mailbox' && (await one(db, 'SELECT 1 FROM email_senders WHERE sub_account_id = $1 AND account_id = $2 AND address = $3 LIMIT 1', [place.subAccountId, place.accountId, email.from_address])) !== undefined;
      const domain = own ? await domainByName(db, place, email.from_address.slice(email.from_address.lastIndexOf('@') + 1)) : undefined;
      if (own && !canSend(domain)) {
        return { dispatch: { stop: { status: 'failed', reason: `Not sent: ${email.from_address} is not a verified sender address now: ${domain?.status_reason ?? 'its sending domain was removed'}` } } };
      }
      if (!email.test) {
        const copies = email as EmailRow & { cc_addresses: string[]; bcc_addresses: string[] | null };
        const { stop } = await sendGate(context, db, place, deps, {
          to: email.to_addresses,
          cc: copies.cc_addresses,
          bcc: copies.bcc_addresses ?? [],
          contactId: email.contact_id,
          purpose: email.purpose,
          topic: email.topic,
          leaving: true,
        });
        if (stop) return { dispatch: { stop: { status: `${stop.status}:${stop.reason}`, reason: stop.detail } } };
        if (domain && email.via === 'ours' && email.purpose === 'marketing' && domain.marketing_paused_at !== null) {
          return { dispatch: { stop: { status: 'held:health-paused', reason: `Held: marketing email from ${domain.domain} is paused for sending health. ${domain.paused_reason ?? ''}`.trim() } } };
        }
        if (domain && email.via === 'ours' && email.purpose === 'marketing' && email.status === 'held') {
          const wait = await warmUpWait(db, place, domain, email, deps.now());
          if (wait !== null) return { dispatch: { later: { at: wait.toISOString(), reason: `Held: ${domain.domain} is warming up and has sent today's emails; it goes on a later day.` } } };
        }
      }
      const row = email as EmailRow & {
        from_name: string | null;
        html: string | null;
        text: string | null;
        send_html: string | null;
        send_text: string | null;
        cc_addresses: string[];
        headers: Record<string, string> | null;
        attachments: { fileName: string; contentType: string; contentBase64: string }[] | null;
      };
      const html = row.send_html ?? row.html;
      const text = row.send_text ?? row.text;
      const mailbox =
        email.via === 'mailbox' && email.mailbox_id
          ? await one<{ status: string; credential_ref: string | null }>(db, 'SELECT status, credential_ref FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
              place.subAccountId,
              place.accountId,
              email.mailbox_id,
            ])
          : null;
      if (email.via === 'mailbox' && (mailbox?.status !== 'connected' || !mailbox.credential_ref)) {
        return { dispatch: { stop: { status: 'failed', reason: 'Not sent: the mailbox it goes through needs to reconnect. Sign in to it again, then send it again.' } } };
      }
      const thread = (row as { reply_thread?: { providerId: string; threadId?: string; messageId?: string; references?: string[] } | null }).reply_thread ?? null;
      const send: DispatchMessage = {
        channel: dispatchChannel(email.via, email.own_provider),
        to,
        from: email.from_address,
        body: text ?? '',
        subject: email.subject,
        ...(mailbox?.credential_ref ? { account: mailbox.credential_ref } : {}),
        ...(thread ? { answers: thread } : {}),
        ...(email.own_provider_id ? { account: email.own_provider_id } : {}),
        ...(row.from_name ? { fromName: row.from_name } : {}),
        ...(html ? { html } : {}),
        ...(row.cc_addresses.length ? { cc: row.cc_addresses } : {}),
        ...((row as { bcc_addresses?: string[] | null }).bcc_addresses?.length ? { bcc: (row as { bcc_addresses: string[] }).bcc_addresses } : {}),
        ...(email.reply_to ? { replyTo: email.reply_to } : {}),
        ...(row.headers && Object.keys(row.headers).length ? { headers: row.headers } : {}),
        ...(row.attachments?.length ? { media: row.attachments } : {}),
        ...(email.via === 'mailbox' ? {} : { tracking: { opens: email.track_opens, clicks: email.track_clicks } }),
      };
      const recipients = { ...row, bcc_addresses: (row as { bcc_addresses?: string[] | null }).bcc_addresses ?? [] };
      return { dispatch: { send, consent: emailConsent(recipients), charge: emailCharge(recipients) } };
    },
  });

  const settle = recordTool({
    name: 'email.dispatch.settle',
    title: 'Record what became of a queued email',
    description:
      "For the dispatcher only: what the provider answered when the email was handed over, recorded on the email (sent with the provider's id, refused, failed, unknown, or stopped by the send gate as it left), and on its conversation message when it has one. A mailbox whose sign-in the provider refused as taken back (revoked) waits to be signed in to again.",
    input: DispatchSettlement,
    output: z.object({ id: z.uuid(), status: z.string() }),
    tables: ['email_messages', 'email_mailboxes'],
    actionClass: 'irreversible',
    undo: { none: 'What a provider answered stays what it answered.' },
    permission: { module: 'conversations', action: 'send' },
    principals: ['system'],
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: 'ses-0001' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const seen = ((await loadRow(db, place, EMAIL_KIND, input.id)) ?? null) as EmailRow | null;
      await takeEmailMessage(context, seen?.message_id ?? null, 'dispatcher');
      const email = ((await loadRow(db, place, EMAIL_KIND, input.id, { lock: true })) ?? null) as EmailRow | null;
      if (!email) return { id: input.id, status: 'gone' };
      const pending = email.status === 'queued' || email.status === 'held';
      const sets: Record<string, unknown> = {};
      let conversationStatus: string | undefined;
      let conversationReason: string | undefined;
      switch (input.outcome) {
        case 'sent':
          if (pending) Object.assign(sets, { status: 'sent', sent_at: new Date(deps.now()), status_detail: null, block_reason: null });
          if (input.providerId !== undefined) sets['provider_id'] = input.providerId;
          break;
        case 'refused':
          Object.assign(sets, { status: 'failed', status_detail: `The provider refused it${input.reason ? `: ${input.reason}` : ''}${input.code ? ` (error ${input.code})` : ''}.` });
          if (email.via === 'own-provider' && email.own_provider_id && (input.code === '401' || input.code === '403' || input.code === 'revoked')) {
            context.activity.event({ type: 'provider.credentials-refused', schemaVersion: 1, recordKind: 'own-provider', recordId: email.own_provider_id, data: {} });
          }
          if (input.code === 'revoked' && email.via === 'mailbox' && email.mailbox_id) await signInTakenBack(context, db, place, email.mailbox_id);
          break;
        case 'failed':
          Object.assign(sets, { status: 'failed', status_detail: input.reason ?? 'Not sent: it could not be handed to the provider.' });
          break;
        case 'unknown':
          sets['status_detail'] = input.reason ?? 'We cannot tell whether it reached the provider, so it is not sent again.';
          break;
        case 'stopped': {
          const [status = 'failed', named = ''] = (input.status ?? 'failed').split(':');
          const reason = named || gateReason(input.code);
          const kept = status === 'blocked' || status === 'held' ? status : 'failed';
          const copyWords = kept === 'blocked' ? copyConsentStop(email, input) : null;
          if (copyWords !== null) conversationReason = copyWords;
          const words = copyWords ?? (kept === 'blocked' && isWalletRefusal(input.code) ? walletNotSent(input.code) : (input.reason ?? null));
          Object.assign(sets, { status: kept, status_detail: words, block_reason: BLOCK_REASONS.has(reason) ? (reason as BlockReason) : null });
          conversationStatus = status === 'cancelled' ? 'cancelled' : kept === 'held' ? 'failed' : kept;
          break;
        }
      }
      const columns = Object.keys(sets);
      if (columns.length === 0) sets['status_detail'] = email.status_detail;
      if (sets['block_reason'] !== 'wallet-empty') Object.assign(sets, { send_html: null, send_text: null });
      const names = Object.keys(sets);
      await db.query(
        `UPDATE email_messages SET ${names.map((c, i) => `${c} = $${i + 4}`).join(', ')}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, email.id, ...names.map((c) => sets[c])],
      );
      const after = ((await loadRow(db, place, EMAIL_KIND, email.id)) ?? null) as EmailRow | null;
      if (!after) throw new Error(`the email ${email.id} is gone`);
      logChange(context, EMAIL_KIND, email, after);
      const sent = input.outcome === 'sent';
      if (email.charged && (sent || (input.reservationId !== undefined && input.outcome !== 'unknown'))) {
        recordUsage(context.activity, {
          key: `email:send:${email.id}`,
          item: EMAIL_ITEM,
          quantity: sent ? recipientsOf(email) : 0,
          ...(input.reservationId === undefined ? {} : { reservationId: input.reservationId }),
          ...(input.providerId === undefined ? {} : { providerRef: input.providerId }),
        });
      }
      if (email.message_id) {
        const reported = await callTool(context, 'conversations.dispatch.settle', {
          ...input,
          id: email.message_id,
          ...(conversationStatus === undefined ? {} : { status: conversationStatus }),
          ...(conversationReason === undefined ? {} : { reason: conversationReason }),
        });
        if (!reported.ok && reported.error.code !== 'unknown_tool') throw passUp(reported);
      }
      return { id: email.id, status: after.status };
    },
  });

  return [prepare, settle];
}
