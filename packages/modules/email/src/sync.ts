// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one, type Place } from '@mados/record-core';
import { senderProven } from '@mados/shared';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { mailboxNeedsReconnect } from './attention.ts';
import { addressKey, callTool, passUp } from './common.ts';
import { loadRow, logChange, MAILBOX } from './objects.ts';
import type { EmailDeps, MailboxService, SyncedMail } from './providers.ts';

const WITHDRAWN = 'The provider withdrew access to this mailbox; sign in again to reconnect it.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const noNul = (text: string) => text.replaceAll(String.fromCharCode(0), '');
const noNulOr = (text: string | undefined) => (text === undefined ? undefined : noNul(text));

function withoutNul(mail: SyncedMail): SyncedMail {
  const threadId = noNulOr(mail.threadId);
  const messageId = noNulOr(mail.messageId);
  const inReplyTo = noNulOr(mail.inReplyTo);
  return {
    ...mail,
    id: noNul(mail.id),
    from: noNul(mail.from),
    to: mail.to.map(noNul),
    ...(mail.cc ? { cc: mail.cc.map(noNul) } : {}),
    ...(mail.bcc ? { bcc: mail.bcc.map(noNul) } : {}),
    subject: noNul(mail.subject),
    text: noNul(mail.text),
    ...(mail.html === undefined || mail.html === null ? {} : { html: noNul(mail.html) }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(mail.references ? { references: mail.references.map(noNul) } : {}),
    ...(mail.bounce
      ? { bounce: { messageId: noNul(mail.bounce.messageId), failed: mail.bounce.failed.map((f) => ({ recipient: noNul(f.recipient), status: noNulOr(f.status ?? undefined) ?? null, reason: noNulOr(f.reason ?? undefined) ?? null })) } }
      : {}),
  };
}

export async function mailboxWaits(context: ToolContext, db: ClientBase, place: Place, box: { id: string; address: string; provider: string }, why: string): Promise<void> {
  const before = await loadRow(db, place, MAILBOX, box.id, { lock: true });
  await db.query(
    "UPDATE email_mailboxes SET status = 'needs-reconnect', status_reason = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
    [place.subAccountId, place.accountId, box.id, why],
  );
  const after = await loadRow(db, place, MAILBOX, box.id);
  if (before && after) logChange(context, MAILBOX, before, after);
  mailboxNeedsReconnect(context, box, why);
}

export interface MailboxSynced {
  applied: boolean;
  messageId: string | null;
}

export async function syncMailbox(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, credentialRef: string): Promise<MailboxSynced> {
  const service = deps.mailboxes;
  const box = await one<{ id: string; owner_id: string; address: string; provider: string; sync_cursor: string | null; first_connected_at: Date }>(
    db,
    "SELECT id, owner_id, address, provider, sync_cursor, coalesce(first_connected_at, connected_at) AS first_connected_at FROM email_mailboxes WHERE sub_account_id = $1 AND account_id = $2 AND credential_ref = $3 AND status = 'connected' FOR UPDATE",
    [place.subAccountId, place.accountId, credentialRef],
  );
  if (!box || !service?.changes) {
    context.activity.keep();
    return { applied: false, messageId: null };
  }
  const now = new Date(deps.now());
  const pulled = await service.changes(credentialRef, box.sync_cursor);
  if (!pulled.ok && pulled.reason === 'rate-limited') {
    await db.query('UPDATE email_mailboxes SET sync_deferred_at = coalesce(sync_deferred_at, $4) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      box.id,
      now,
    ]);
    context.activity.keep();
    return { applied: false, messageId: null };
  }
  if (!pulled.ok) {
    const why = pulled.detail ? `${pulled.detail.replace(/\.?$/, '.')} Sign in again to reconnect it.` : WITHDRAWN;
    await mailboxWaits(context, db, place, box, why);
    return { applied: false, messageId: null };
  }
  let added = 0;
  let skipped = 0;
  let linked = 0;
  let messageId: string | null = null;
  const at = (iso: string) => (Number.isFinite(Date.parse(iso)) ? new Date(iso) : now);
  const taken = (mail: (typeof pulled.mail)[number], conversationMessageId: string | null, ours: boolean, refused: string | null = null) =>
    db.query(
      `INSERT INTO email_mailbox_mail (sub_account_id, account_id, mailbox_id, provider_id, folder, thread_id, rfc_message_id, references_ids, conversation_message_id, ours, at, created_at, refused)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $13) ON CONFLICT DO NOTHING`,
      [
        place.subAccountId,
        place.accountId,
        box.id,
        mail.id,
        mail.folder,
        mail.threadId ?? null,
        mail.messageId ?? null,
        mail.references ?? [],
        conversationMessageId,
        ours,
        at(mail.at),
        now,
        refused === null ? null : refused.slice(0, 500),
      ],
    );
  let refused = 0;
  for (const raw of [...pulled.mail.filter((m) => m.bounce === undefined), ...pulled.mail.filter((m) => m.bounce !== undefined)]) {
    const mail = withoutNul(raw);
    const known = await one<{ provider_id: string }>(
      db,
      'SELECT provider_id FROM email_mailbox_mail WHERE sub_account_id = $1 AND account_id = $2 AND mailbox_id = $3 AND provider_id = $4',
      [place.subAccountId, place.accountId, box.id, mail.id],
    );
    if (known) continue;
    if (mail.bounce !== undefined && mail.folder === 'inbox') {
      const reported = await one<{ conversation_message_id: string; to_addresses: string[] }>(
        db,
        `SELECT mm.conversation_message_id, e.to_addresses FROM email_mailbox_mail mm
           JOIN email_messages e ON e.sub_account_id = mm.sub_account_id AND e.account_id = mm.account_id AND e.message_id = mm.conversation_message_id AND e.mailbox_id = mm.mailbox_id
          WHERE mm.sub_account_id = $1 AND mm.account_id = $2 AND mm.mailbox_id = $3 AND mm.folder = 'sent' AND mm.ours AND mm.rfc_message_id = $4 LIMIT 1`,
        [place.subAccountId, place.accountId, box.id, mail.bounce.messageId],
      );
      const went = new Set((reported?.to_addresses ?? []).map(addressKey));
      const failure = mail.bounce.failed.find((f) => went.has(addressKey(f.recipient)));
      if (reported && failure) {
        const { reason, status } = failure;
        const result = await callTool(
          context,
          'conversations.status.report',
          { messageId: reported.conversation_message_id, status: 'failed', ...(reason ? { reason } : {}), ...(status ? { errorCode: status } : {}) },
          `${mail.id}:bounce`,
        );
        if (!result.ok && result.error.code !== 'unknown_tool' && result.error.code !== 'not_found') throw passUp(result);
      }
      skipped++;
      await taken(mail, null, false);
      continue;
    }
    if (mail.ours !== undefined) {
      const email = UUID.test(mail.ours)
        ? await one<{ message_id: string | null }>(db, 'SELECT message_id FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND mailbox_id = $4', [
            place.subAccountId,
            place.accountId,
            mail.ours,
            box.id,
          ])
        : undefined;
      if (email) {
        await taken(mail, email.message_id, true);
        linked++;
        continue;
      }
    }
    const sent = mail.folder === 'sent';
    const self = addressKey(box.address);
    const fromSelf = !sent && addressKey(mail.from) === self;
    if (fromSelf && !senderProven(mail.authentication)) {
      skipped++;
      await taken(mail, null, false);
      continue;
    }
    const own = sent || fromSelf;
    if (own && mail.messageId !== undefined && (!sent || [...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])].some((a) => addressKey(a) === self))) {
      const twin = await one<{ conversation_message_id: string }>(
        db,
        'SELECT conversation_message_id FROM email_mailbox_mail WHERE sub_account_id = $1 AND account_id = $2 AND mailbox_id = $3 AND rfc_message_id = $4 AND conversation_message_id IS NOT NULL LIMIT 1',
        [place.subAccountId, place.accountId, box.id, mail.messageId],
      );
      if (twin) {
        await taken(mail, twin.conversation_message_id, false);
        linked++;
        continue;
      }
    }
    const history = at(mail.at).getTime() < box.first_connected_at.getTime();
    const result = await callTool(
      context,
      'conversations.inbound.add',
      {
        channel: 'email',
        mailboxId: box.id,
        mailboxAddress: box.address,
        direction: own ? 'outbound' : 'inbound',
        from: mail.from,
        to: mail.to,
        ...(mail.cc?.length ? { cc: mail.cc } : {}),
        ...(mail.bcc?.length ? { bcc: mail.bcc } : {}),
        subject: mail.subject,
        ...(mail.html ? { html: mail.html } : {}),
        body: mail.text,
        externalId: `mailbox:${box.owner_id}:${box.address}:${mail.id}`,
        at: mail.at,
        ...(history ? { history: true } : {}),
        ...(mail.automated ? { automated: true } : {}),
      },
      mail.id,
    );
    if (result.ok) {
      added++;
      const id = (result.data as { id?: string }).id ?? null;
      messageId = id ?? messageId;
      await taken(mail, id, false);
    } else if (result.error.code === 'not_found' || result.error.code === 'unknown_tool') {
      skipped++;
      await taken(mail, null, false);
    } else if (result.error.code === 'invalid_input') {
      refused++;
      await taken(mail, null, false, result.error.message);
    } else {
      throw passUp(result);
    }
  }
  await db.query('UPDATE email_mailboxes SET sync_cursor = $4, last_sync_at = $5, sync_deferred_at = NULL, sync_backlog = $6 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    box.id,
    pulled.cursor,
    now,
    pulled.more ? Math.max(1, pulled.backlog ?? 1) : 0,
  ]);
  if (added + skipped + linked + refused === 0) context.activity.keep();
  else context.activity.event({ type: 'mailboxes.synced', schemaVersion: 1, data: { mailboxId: box.id, added, skipped, refused } });
  return { applied: added > 0, messageId };
}

export function mailboxSight(viewer: string | null): (param: (value: unknown) => string) => string {
  return (param) =>
    `(m.mailbox_id IS NULL OR m.author_kind IS NOT NULL OR m.mailbox_id IN (SELECT mb.id FROM email_mailboxes mb WHERE mb.sub_account_id = m.sub_account_id AND mb.account_id = m.account_id
       AND (mb.visibility = 'shared' OR mb.status = 'disconnected'${viewer === null ? '' : ` OR mb.owner_id = ${param(viewer)}::uuid`})))`;
}

export const RECONCILE_EVERY_MS = 10_000;

export function startMailboxSync(service: MailboxService | null | undefined, options: { everyMs?: number; onError: (error: unknown) => void }): { stop(): Promise<void> } {
  const reconcile = service?.reconcile?.bind(service);
  if (!reconcile) return { stop: () => Promise.resolve() };
  let running: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (running) return;
    running = reconcile()
      .catch((error: unknown) => options.onError(error))
      .finally(() => {
        running = null;
      });
  }, options.everyMs ?? RECONCILE_EVERY_MS);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
