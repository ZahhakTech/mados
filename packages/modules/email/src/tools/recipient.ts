// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, derivedId, forbidden, invalid, one, placeOf, type Place, PRINCIPALS, recordsWith, recordTool, rows } from '@mados/record-core';
import { claimsPart, sameValue, uuidv7, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { callTool, passUp, senderName, subAccountName } from '../common.ts';
import { loadRow, logChange, PREFERENCES, SUPPRESSION, type Row } from '../objects.ts';
import { neutralFrom, type EmailDeps } from '../providers.ts';
import { Preferences } from '../schemas.ts';
import { LINK_TOKEN_KIND, linkExpiry, linkUrl, readLink, type LinkClaims } from '../tokens.ts';
import { canSend, defaultSender, liveDomain } from './domains.ts';
import { insertEmail, linkToken, recipientOrigin } from './sending.ts';
import { frameSystemEmail } from '../system-email.ts';
import { BoundedInstant } from '@mados/shared/local-time';

const WITH_VISITORS: readonly PrincipalKind[] = [...PRINCIPALS, 'visitor'];

const linkOf = (input: { token?: string | undefined }) => (input.token === undefined ? null : { kind: LINK_TOKEN_KIND, value: claimsPart(input.token) });

const EXPIRED = 'This confirmation link has expired. Ask again from the preferences link in an email, and confirm from the new email within 7 days.';
const NOT_VALID = 'This link is not valid: it may have been changed or cut short. We can send a link to your preferences page to your address instead.';

interface PrefsRow extends Row {
  address: string;
  topics: string[] | null;
  pending_since: Date | null;
  pending_topics: string[] | null;
}

function claimsOf(deps: EmailDeps, place: Place, token: string, purposes: readonly LinkClaims['purpose'][]): LinkClaims {
  const claims = readLink(deps.linkKey, token);
  if (!claims || !purposes.includes(claims.purpose) || claims.accountId !== place.accountId || claims.subAccountId !== place.subAccountId) throw invalid('token', NOT_VALID);
  const expiry = linkExpiry(claims);
  if (expiry !== null && expiry <= deps.now()) throw invalid('token', EXPIRED);
  return claims;
}

async function prefsRow(db: ClientBase, place: Place, address: string, lock: boolean): Promise<PrefsRow> {
  const id = derivedId('email-preferences', place.accountId, place.subAccountId, address);
  if (lock) await db.query('INSERT INTO email_preferences (sub_account_id, account_id, id, address) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [place.subAccountId, place.accountId, id, address]);
  const row = (await loadRow(db, place, PREFERENCES, id, { lock })) as PrefsRow | undefined;
  return row ?? { id, version: 0, address, topics: null, pending_since: null, pending_topics: null };
}

async function activeUnsubscribe(db: ClientBase, place: Place, address: string) {
  return one<Row & { at: Date }>(
    db,
    "SELECT * FROM email_suppressions WHERE sub_account_id = $1 AND account_id = $2 AND address = $3 AND reason = 'unsubscribe' AND cleared_at IS NULL ORDER BY at DESC LIMIT 1",
    [place.subAccountId, place.accountId, address],
  );
}

async function preferencesOut(db: ClientBase, place: Place, row: PrefsRow): Promise<z.input<typeof Preferences>> {
  let subscribed: string[];
  if (await activeUnsubscribe(db, place, row.address)) subscribed = [];
  else if (row.topics !== null) subscribed = row.topics;
  else {
    const known = await rows<{ topic: string }>(
      db,
      'SELECT DISTINCT topic FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND topic IS NOT NULL ORDER BY topic',
      [place.subAccountId, place.accountId],
    );
    subscribed = known.map((k) => k.topic);
  }
  return { address: row.address, subscribed, pendingConfirmation: row.pending_since !== null };
}

async function withdraw(context: ToolContext, deps: EmailDeps, address: string, method: string): Promise<void> {
  if (!deps.consent) return;
  const result = await callTool(context, 'consent.withdraw', { destination: { email: address }, kind: 'opt-out', channel: 'email', purpose: 'marketing', method });
  if (!result.ok && result.error.code !== 'unknown_tool') throw passUp(result);
}

async function resubscribe(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, address: string, token: string): Promise<void> {
  if (!deps.consent) return;
  const result = await callTool(context, 'consent.record', {
    kind: 'consent',
    destination: { email: address },
    channel: 'email',
    purpose: 'marketing',
    source: 'web-form',
    wording: `Confirm you want email from ${await subAccountName(db, place)} again`,
    evidence: { pageUrl: linkUrl(await recipientOrigin(deps, place), 'confirm', token) },
    doubleOptIn: false,
  });
  if (!result.ok && result.error.code !== 'unknown_tool') throw passUp(result);
}

async function unsubscribe(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, address: string, emailId: string | null, method: string): Promise<Date> {
  const now = new Date(deps.now());
  const id = uuidv7();
  await db.query(
    `INSERT INTO email_suppressions (sub_account_id, account_id, id, address, scope, reason, email_id, at) VALUES ($1, $2, $3, $4, 'sending-business', 'unsubscribe', $5, $6)`,
    [place.subAccountId, place.accountId, id, address, emailId, now],
  );
  const made = await loadRow(db, place, SUPPRESSION, id);
  if (made) logChange(context, SUPPRESSION, null, made);
  const prefs = await prefsRow(db, place, address, true);
  if (prefs.topics === null || prefs.topics.length > 0 || prefs.pending_since !== null) {
    await db.query('UPDATE email_preferences SET topics = $4, pending_since = NULL, pending_topics = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      prefs.id,
      [],
    ]);
    const after = await loadRow(db, place, PREFERENCES, prefs.id);
    if (after) logChange(context, PREFERENCES, prefs, after);
  }
  if (emailId !== null) {
    await db.query(`INSERT INTO email_events (sub_account_id, account_id, id, email_id, type, at) SELECT $1, $2, $3, $4, 'unsubscribed', $5 WHERE EXISTS (SELECT 1 FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $4)`, [
      place.subAccountId,
      place.accountId,
      uuidv7(),
      emailId,
      now,
    ]);
  }
  await withdraw(context, deps, address, method);
  const email = emailId === null ? null : await one<{ contact_id: string | null; message_id: string | null }>(db, 'SELECT contact_id, message_id FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, emailId]);
  const contactId = email?.contact_id ?? (await recordsWith(db, place, 'contact', 'email', address))[0] ?? null;
  context.activity.event({ type: 'email.unsubscribed', schemaVersion: 1, data: { address, emailId, contactId, messageId: email?.message_id ?? null, method, suppressionId: id } });
  return now;
}

export function recipientTools(deps: EmailDeps): AnyTool[] {
  const unsubscribeTool = recordTool({
    name: 'email.unsubscribe',
    title: 'Unsubscribe in one click',
    description:
      "The recipient's one-click unsubscribe (RFC 8058), with the token from the email's List-Unsubscribe link or footer. Stops this business's marketing email to the address, and records the withdrawal in the consent ledger. Other businesses are not affected.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({ address: z.string(), sendingBusiness: z.string(), unsubscribedAt: BoundedInstant }),
    tables: ['email_suppressions', 'email_preferences', 'email_events'],
    actionClass: 'irreversible',
    principals: WITH_VISITORS,
    visitor: { token: linkOf, ...(deps.consent ? { mayCall: ['consent.withdraw'] } : {}) },
    permission: { module: 'email', action: 'create' },
    examples: [{ token: 'not-a-real-token' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const claims = claimsOf(deps, place, input.token, ['unsubscribe', 'preferences']);
      const address = claims.address;
      const existing = await activeUnsubscribe(db, place, address);
      let at: Date;
      if (existing) {
        context.activity.event({ type: 'email-unsubscribes.kept', schemaVersion: 1, data: { address } });
        at = existing.at;
      } else {
        at = await unsubscribe(context, db, place, deps, address, claims.emailId, 'unsubscribe-link');
      }
      return { address, sendingBusiness: await subAccountName(db, place), unsubscribedAt: at.toISOString() };
    },
  });

  const update = recordTool({
    name: 'email.preferences.update',
    title: 'Change email preferences',
    description:
      "The recipient's preferences page, with the token from the email's footer: keep only some marketing topics, unsubscribe from all, or ask to subscribe again, which waits for confirmation from the person's own address (the confirmation link's token with confirm: true). Staff and agents naming a Contact are refused: only the person can subscribe again.",
    input: z.object({
      token: z.string().min(1).optional(),
      contactId: z.uuid().optional(),
      subscribed: z.union([z.literal('all'), z.array(z.string())]).optional(),
      confirm: z.boolean().optional(),
    }),
    output: Preferences,
    tables: ['email_suppressions', 'email_preferences', 'email_messages'],
    actionClass: 'irreversible',
    principals: WITH_VISITORS,
    visitor: { token: linkOf, ...(deps.consent ? { mayCall: ['consent.withdraw', 'consent.check', 'consent.record'] } : {}) },
    permission: { module: 'email', action: 'create' },
    examples: [{ token: 'not-a-real-token', subscribed: ['newsletters'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.contactId !== undefined) {
        throw forbidden('Only the person can change their email preferences, and only they can subscribe again, from their own address. Staff and agents cannot do it for them.');
      }
      if (input.token === undefined) throw invalid('token', 'Open the preferences page from the link in an email: it carries the token.');
      const now = new Date(deps.now());

      if (input.confirm === true) {
        const claims = claimsOf(deps, place, input.token, ['confirm']);
        const before = await prefsRow(db, place, claims.address, true);
        if (before.pending_since === null) {
          context.activity.event({ type: 'email-preferences.kept', schemaVersion: 1, data: { address: claims.address } });
          return preferencesOut(db, place, before);
        }
        const suppressions = await rows<Row>(
          db,
          "SELECT * FROM email_suppressions WHERE sub_account_id = $1 AND account_id = $2 AND address = $3 AND reason = 'unsubscribe' AND cleared_at IS NULL FOR UPDATE",
          [place.subAccountId, place.accountId, claims.address],
        );
        for (const s of suppressions) {
          await db.query('UPDATE email_suppressions SET cleared_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, s.id, now]);
          const after = await loadRow(db, place, SUPPRESSION, s.id);
          if (after) logChange(context, SUPPRESSION, s, after);
        }
        await db.query('UPDATE email_preferences SET topics = pending_topics, pending_since = NULL, pending_topics = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          before.id,
        ]);
        const after = (await loadRow(db, place, PREFERENCES, before.id)) as PrefsRow | undefined;
        if (!after) throw new Error('the preferences went missing');
        logChange(context, PREFERENCES, before, after);
        await resubscribe(context, db, place, deps, claims.address, input.token);
        return preferencesOut(db, place, after);
      }

      const claims = claimsOf(deps, place, input.token, ['preferences', 'unsubscribe']);
      const address = claims.address;
      const wanted = input.subscribed;
      if (wanted === undefined) throw invalid('subscribed', 'Say which topics to keep, or "all" to subscribe again.');
      const topics = wanted === 'all' ? null : [...new Set(wanted.map((t) => t.trim().toLowerCase()).filter(Boolean))].sort();
      if (topics !== null && topics.length === 0) {
        if (await activeUnsubscribe(db, place, address)) {
          context.activity.event({ type: 'email-preferences.kept', schemaVersion: 1, data: { address } });
        } else {
          await unsubscribe(context, db, place, deps, address, claims.emailId, 'preferences');
        }
        return preferencesOut(db, place, await prefsRow(db, place, address, false));
      }
      const before = await prefsRow(db, place, address, true);
      if (await activeUnsubscribe(db, place, address)) {
        await db.query('UPDATE email_preferences SET pending_since = $4, pending_topics = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          before.id,
          now,
          topics,
        ]);
        const after = (await loadRow(db, place, PREFERENCES, before.id)) as PrefsRow | undefined;
        if (!after) throw new Error('the preferences went missing');
        logChange(context, PREFERENCES, before, after);
        await confirmationEmail(context, db, place, deps, address);
        return preferencesOut(db, place, after);
      }
      if (sameValue(before.topics, topics)) {
        context.activity.event({ type: 'email-preferences.kept', schemaVersion: 1, data: { address } });
        return preferencesOut(db, place, before);
      }
      await db.query('UPDATE email_preferences SET topics = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, topics]);
      const after = (await loadRow(db, place, PREFERENCES, before.id)) as PrefsRow | undefined;
      if (!after) throw new Error('the preferences went missing');
      logChange(context, PREFERENCES, before, after);
      return preferencesOut(db, place, after);
    },
  });

  return [unsubscribeTool, update];
}

async function confirmationEmail(context: ToolContext, db: ClientBase, place: Place, deps: EmailDeps, address: string): Promise<void> {
  const token = await linkToken(db, deps, { purpose: 'confirm', accountId: place.accountId, subAccountId: place.subAccountId, address, emailId: null, at: deps.now() });
  const url = linkUrl(await recipientOrigin(deps, place), 'confirm', token);
  const business = await subAccountName(db, place);
  const sender = await defaultSender(db, place, null);
  const ready = sender && canSend(await liveDomain(db, place, sender.domain_id)) ? sender : undefined;
  const fromName = await senderName(db, place, ready?.display_name);
  const subject = `Confirm you want email from ${business} again`;
  const email = frameSystemEmail(
    { action: { label: 'Confirm', url } },
    { subject, html: null, text: `You asked to get email from ${business} again. Confirm here: ${url}\nIf you did not ask, ignore this email and nothing changes.`, purpose: 'informational:preferences' },
    { business: fromName, from: [business], links: [] },
  );
  await insertEmail(context, db, place, deps, {
    to: [address],
    cc: [],
    contactId: null,
    messageId: null,
    mailboxId: null,
    templateId: null,
    from: ready?.address ?? neutralFrom(deps),
    fromName,
    subject,
    html: email.html,
    text: email.text,
    attachments: [],
    purpose: 'informational:preferences',
    topic: null,
    status: 'queued',
    blockReason: null,
    statusDetail: null,
    replyTo: null,
    via: 'ours',
    test: false,
    dueAt: null,
  });
}
