// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { EXAMPLE_ID, dbOf, forbidden, holdRecords, invalid, kept, one, placeOf, recordTool, rows, standardValues, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, VISITOR_SENDS, countVisitorSends, notAGuess, proofSecret, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { entitlementsOf, type EntitlementRow } from '../access.ts';
import { isMember, logMember, memberName, memberRow, putMember } from '../members.ts';
import { PORTAL_TOKEN, portalBySlug, portalOfPlace } from '../portal.ts';
import { logPost, updatePost, POST_COLUMNS, type PostRow } from '../posts.ts';
import { MEMBERSHIPS, MEMBER_DATA, findObject } from '../store.ts';
import { SIGN_IN_EMAIL, portalSignIn, requestLink, type MemberPasswords } from './auth.ts';
import { Id, Instant, MEMBER } from './common.ts';
import { endOffer } from './entitlements.ts';
import { businessName } from './portal.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export const DELETED_SELF = 'memberships.member.deleted-self';
export const ERASURE_DECLINED = 'memberships.erasure.declined';
const ERASURE_KIND = 'erasure-request';
const ACCOUNT_PURPOSE = 'informational:portal-account';

export const KEPT_AFTER_DELETION = [
  'Your Contact record, until the business completes or declines your erasure request within the legal deadline.',
  'Invoices, payments and receipts, which the law requires the business to keep.',
  'Your choice not to receive marketing, so it stays respected.',
];

const Ending = z.object({ subscriptionId: Id, offerId: Id.nullable(), offerName: z.string().nullable() });

async function paymentsOf(db: ClientBase, place: Place, held: readonly EntitlementRow[]): Promise<z.output<typeof Ending>[]> {
  const out: z.output<typeof Ending>[] = [];
  for (const e of held) {
    const subscriptionId = e.source === 'purchase' && typeof e.surfaces['subscriptionId'] === 'string' ? e.surfaces['subscriptionId'] : null;
    if (subscriptionId === null || out.some((o) => o.subscriptionId === subscriptionId)) continue;
    const offer = e.offer_id === null ? null : await findObject(db, place, 'offer', e.offer_id, { trash: true });
    out.push({ subscriptionId, offerId: e.offer_id, offerName: offer?.name ?? null });
  }
  return out;
}

async function deleteMember(context: ToolContext, db: ClientBase, place: Place, contactId: string, passwords: MemberPasswords | null) {
  const at = context.now();
  const before = await memberRow(db, place, contactId, true);
  if (!isMember(before) || before === null) throw new ToolError({ code: 'unauthenticated', message: 'There is no portal account to delete here.' });
  const held = await entitlementsOf(db, place, { contactIds: [contactId], unendedOnly: true });
  const ending = await paymentsOf(db, place, held);
  for (const e of held) await endOffer(context, db, place, e, 'deleted');
  const posts = await rows<PostRow>(
    db,
    `SELECT ${POST_COLUMNS} FROM membership_posts p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.author_kind = 'member' AND p.author_id = $3 AND p.deleted_at IS NULL FOR UPDATE`,
    [place.subAccountId, place.accountId, contactId],
  );
  for (const p of posts) {
    const gone = await updatePost(db, place, p, at, { deletedAt: new Date(at) });
    logPost(context, p, gone);
  }
  await db.query("UPDATE membership_group_members SET status = 'left', left_at = $4, answers = '[]'::jsonb, updated_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND status <> 'banned'", [
    place.subAccountId,
    place.accountId,
    contactId,
    new Date(at),
  ]);
  if (before.subject !== null && passwords !== null) await passwords.endSessions({ accountId: place.accountId }, before.subject);
  await db.query('UPDATE membership_members SET subject = NULL, permission_version = permission_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, contactId]);
  const after = await putMember(db, place, contactId, at, { status: 'deleted', invitedAt: before.invited_at, invitedBy: before.invited_by, joinedAt: before.joined_at, removedAt: new Date(at), profile: {} });
  logMember(context, before, after);
  context.activity.event({ type: DELETED_SELF, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId } });
  return { deleted: true as const, kept: KEPT_AFTER_DELETION, ending };
}

export function deletionTools(deps: { passwords: MemberPasswords | null }): AnyTool[] {
  const deleteSelf = recordTool({
    name: 'memberships.members.delete-self',
    title: 'Delete my portal account',
    description:
      "A Member deletes their own portal account: signed in, confirming with their password; or signed out, from the Brand's deletion link, with their email and the one-time code sent to it (memberships.auth.delete-code). Their sign-in, entitlements, portal profile and community posts go at once, their recurring payments for this portal's Offers are cancelled (ending, which memberships.members.delete-self.preview lists before they confirm), their accounts at other portals stay, and the answer says what the business keeps and why. The business gets an erasure request for their Contact. Staff cannot undo it.",
    input: z.object({ password: proofSecret(z.string().max(1000)).optional(), portal: z.string().min(1).max(100).optional(), email: z.string().max(320).optional(), code: notAGuess(z.string().min(10).max(200)).optional() }),
    output: z.object({ deleted: z.literal(true), kept: z.array(z.string()), ending: z.array(Ending) }),
    tables: ['membership_members', 'membership_entitlements', 'membership_posts', 'membership_group_members', 'membership_links'],
    actionClass: 'irreversible',
    undo: { none: "A Member's own deletion cannot be undone by staff; invite them again as a new Member." },
    permission: { module: MEMBERSHIPS, action: 'delete' },
    principals: [...MEMBER, 'visitor'],
    attemptLimits: [SIGN_IN_EMAIL],
    visitor: { token: (input) => (input.portal === undefined ? null : { kind: PORTAL_TOKEN, value: input.portal }), proves: 'one-time-code' },
    endsAccess: { journaled: DELETED_SELF },
    copy: MEMBER_DATA,
    examples: [{ password: 'correct horse battery' }, { portal: 'a5e7905efe404975a8dddcd4', email: 'ada@example.com', code: 'aaaaaaaaaaaaaaaaaaaa' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (context.tenant.principal.kind === 'member') {
        const contactId = context.tenant.principal.id;
        const member = await memberRow(db, place, contactId);
        if (!isMember(member) || member === null) throw new ToolError({ code: 'unauthenticated', message: 'There is no portal account to delete here.' });
        const stored = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId)?.['email'];
        const email = typeof stored === 'string' ? stored.trim().toLowerCase() : '';
        const portal = await portalOfPlace(db, place);
        const key = `${portal.id} ${email}`;
        if (input.password !== undefined) await context.attempts.count(SIGN_IN_EMAIL, key);
        const subject = input.password === undefined || deps.passwords === null ? null : await deps.passwords.checkPassword(await portalSignIn(db, place, portal.id), email, input.password);
        if (subject === null || subject !== member.subject) throw new ToolError({ code: 'unauthenticated', message: 'The password is wrong; nothing was deleted.' });
        await context.attempts.passed(SIGN_IN_EMAIL, key);
        return deleteMember(context, db, place, contactId, deps.passwords);
      }
      if (input.portal === undefined || input.code === undefined) throw new ToolError({ code: 'unauthenticated', message: 'Confirm with the code sent to your email; nothing was deleted.' });
      const portal = await portalBySlug(db, place, input.portal);
      const link = await one<{ id: string; contact_id: string; expires_at: Date; used_at: Date | null }>(
        db,
        "SELECT id, contact_id, expires_at, used_at FROM membership_links WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 AND purpose = 'delete' FOR UPDATE",
        [place.subAccountId, place.accountId, sha256(input.code)],
      );
      if (!link || link.used_at !== null || link.expires_at.getTime() <= context.now()) throw new ToolError({ code: 'unauthenticated', message: 'That code does not work; ask for a new one. Nothing was deleted.' });
      await db.query('UPDATE membership_links SET used_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, link.id, new Date(context.now())]);
      void portal;
      return deleteMember(context, db, place, link.contact_id, deps.passwords);
    },
  });

  const code = recordTool({
    name: 'memberships.auth.delete-code',
    title: 'Send a code to delete a portal account',
    description: "From the Brand's deletion link, signed out: sends a one-time code to the email of the Member who holds it in that portal, which confirms the deletion for 15 minutes. The answer is the same for any address.",
    input: z.object({ portal: z.string().min(1).max(100), email: z.string().max(320) }),
    output: z.object({ requested: z.literal(true) }),
    tables: ['membership_links'],
    actionClass: 'irreversible',
    undo: { none: 'A code sent cannot be called back; it expires by itself.' },
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: PORTAL_TOKEN, value: input.portal }) },
    attemptLimits: VISITOR_SENDS,
    copy: MEMBER_DATA,
    examples: [{ portal: 'a5e7905efe404975a8dddcd4', email: 'ada@example.com' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!input.email.includes('@') || (await countVisitorSends(context, [input.email])) !== null) return kept(context, { requested: true as const });
      const portal = await portalBySlug(db, place, input.portal).catch(() => null);
      if (!portal) return kept(context, { requested: true as const });
      const found = await rows<{ contact_id: string }>(
        db,
        `SELECT m.contact_id FROM membership_members m JOIN contacts c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.contact_id
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND lower(c.email) = lower($3) AND m.status IN ('invited', 'active')
            AND (m.subject IS NOT NULL OR m.invited_email = lower($3)) LIMIT 2`,
        [place.subAccountId, place.accountId, input.email.trim()],
      );
      const contactId = found.length === 1 ? found[0]?.contact_id : undefined;
      if (contactId === undefined) return kept(context, { requested: true as const });
      await requestLink(context, db, place, contactId, 'delete');
      return { requested: true as const };
    },
  });

  const list = recordTool({
    name: 'memberships.erasure-requests.list',
    title: "List Members' erasure requests",
    description: "The erasure requests Members' own deletions filed, open first by their legal deadline, from the platform's erasure requests.",
    input: z.object({ status: z.enum(['open', 'completed', 'declined']).optional() }),
    output: z.object({ requests: z.array(z.object({ id: Id, contactId: Id, status: z.string(), deadline: Instant, reason: z.string().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (input, context) => {
      const read = await context.tools.call('erasure-requests.list', input.status === undefined ? {} : { status: input.status });
      if (!read.ok) throw new ToolError(read.error);
      const all = (read.data as { requests: { id: string; contactId: string; source: string; status: string; deadline: string; reason: string | null }[] }).requests;
      return { requests: all.filter((r) => r.source === 'portal').map((r) => ({ id: r.id, contactId: r.contactId, status: r.status, deadline: r.deadline, reason: r.reason ?? null })) };
    },
  });

  const decide = recordTool({
    name: 'memberships.erasure-requests.decide',
    title: "Decide a Member's erasure request",
    description:
      "Completes a Member's erasure request (erasing the Contact through the platform's erasure, which needs delete in Contacts and an internal agent a person's approval) or declines it with the reason the law allows, which is recorded and sent to them.",
    input: z.object({ id: Id, action: z.enum(['complete', 'decline']), reason: z.string().max(2000).optional() }),
    output: z.object({ id: Id, status: z.enum(['completed', 'declined']) }),
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'An erasure cannot be undone; a declined request can be logged again.' },
    sensitive: { kind: 'permanent', appliesTo: (input) => input.action === 'complete' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    calls: ['erasure-requests.complete', 'erasure-requests.decline'],
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, action: 'decline', reason: 'Invoices must be kept for seven years.' }],
    handler: async (input, context) => {
      if (input.action === 'decline' && (input.reason === undefined || input.reason.trim() === '')) throw invalid('reason', 'Declining needs a reason, which is recorded and sent to them.');
      const result = await context.tools.call(input.action === 'complete' ? 'erasure-requests.complete' : 'erasure-requests.decline', input.action === 'complete' ? { id: input.id } : { id: input.id, reason: input.reason });
      if (!result.ok) {
        if (result.error.code === 'forbidden') throw forbidden(result.error.message);
        throw new ToolError(result.error);
      }
      return { id: input.id, status: input.action === 'complete' ? ('completed' as const) : ('declined' as const) };
    },
  });

  const declined = recordTool({
    name: 'memberships.erasure-requests.tell',
    title: 'Tell a Member why their erasure request was declined',
    description:
      "The platform's own job: once staff decline a Member's erasure request, emails them the decision with the reason given, once per request. A request no longer declined, or a Contact with no email, gets none.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [ERASURE_DECLINED],
    platformCalls: ['erasure-requests.list', 'conversations.send', 'brands.theme.get'],
    examples: [{ eventId: EXAMPLE_ID, type: ERASURE_DECLINED, recordKind: ERASURE_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, skipped });
      if (input.recordKind !== ERASURE_KIND || input.recordId === null) return nothing('The event names no erasure request.');
      const read = await context.tools.call('erasure-requests.list', { status: 'declined' });
      if (!read.ok) throw new ToolError(read.error);
      const request = (read.data as { requests: { id: string; contactId: string; source: string; reason: string | null }[] }).requests.find((r) => r.id === input.recordId && r.source === 'portal');
      if (!request) return nothing('The request is not a declined portal request.');
      await holdRecords(db, place, [request.contactId]);
      const reach = (await standardValues(db, place, 'contact', [request.contactId], ['email'])).get(request.contactId) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('They have no email.');
      const name = await businessName(context, await portalOfPlace(db, place));
      const first = (await memberName(db, place, request.contactId))?.split(' ')[0] ?? '';
      const body = `${first ? `Hi ${first},\n\n` : ''}${name} has declined your request to erase your data, for this reason:\n\n${request.reason ?? ''}\n\nYour portal account stays deleted. Reply to this email if you have questions.`;
      const sent = await context.tools.call('conversations.send', { contactId: request.contactId, channel: 'email', subject: `${name}: your request to erase your data`, body, purpose: ACCOUNT_PURPOSE, system: {} }, { key: `erasure-declined-${request.id}` });
      if (!sent.ok) return { sent: false, skipped: sent.error.message };
      return { sent: true, skipped: null };
    },
  });

  const confirm = recordTool({
    name: 'memberships.deletions.tell',
    title: 'Confirm a Member deleted their portal account',
    description:
      "The platform's own job: once a Member deleted their own portal account, emails them that it is deleted, with what the business keeps and why, once per deletion. A Contact with no email gets none.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [DELETED_SELF],
    platformCalls: ['conversations.send', 'brands.theme.get'],
    examples: [{ eventId: EXAMPLE_ID, type: DELETED_SELF, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, skipped });
      if (input.recordKind !== 'contact' || input.recordId === null) return nothing('The event names no Contact.');
      await holdRecords(db, place, [input.recordId]);
      const member = await memberRow(db, place, input.recordId);
      if (member?.status !== 'deleted') return nothing('They did not delete their portal account.');
      const reach = (await standardValues(db, place, 'contact', [input.recordId], ['email'])).get(input.recordId) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('They have no email.');
      const name = await businessName(context, await portalOfPlace(db, place));
      const first = (await memberName(db, place, input.recordId))?.split(' ')[0] ?? '';
      const body = `${first ? `Hi ${first},\n\n` : ''}Your ${name} portal account is deleted: your sign-in, access, profile and community posts are gone. ${name} keeps only:\n\n${KEPT_AFTER_DELETION.map((k) => `- ${k}`).join('\n')}\n\nIf you did not ask for this, reply to this email.`;
      const sent = await context.tools.call(
        'conversations.send',
        { contactId: input.recordId, channel: 'email', subject: `Your ${name} portal account was deleted`, body, purpose: ACCOUNT_PURPOSE, system: {} },
        { key: `deleted-${input.recordId}-${member.removed_at?.getTime() ?? 0}` },
      );
      if (!sent.ok) return { sent: false, skipped: sent.error.message };
      return { sent: true, skipped: null };
    },
  });

  const file = recordTool({
    name: 'memberships.erasure-requests.file',
    title: "File a Member's erasure request",
    description:
      "The platform's own job: once a Member deleted their own portal account, files an erasure request for their Contact in the business's Needs attention, with its legal deadline, once per deletion.",
    input: EventJobInput,
    output: z.object({ contactId: Id.nullable(), filed: z.boolean(), skipped: z.string().nullable() }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [DELETED_SELF],
    platformCalls: ['erasure-requests.create'],
    examples: [{ eventId: EXAMPLE_ID, type: DELETED_SELF, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { contactId: input.recordId, filed: false, skipped });
      if (input.recordKind !== 'contact' || input.recordId === null) return nothing('The event names no Contact.');
      await holdRecords(db, place, [input.recordId]);
      const member = await memberRow(db, place, input.recordId);
      if (member?.status !== 'deleted') return nothing('They did not delete their portal account.');
      const made = await context.tools.call('erasure-requests.create', { contactId: input.recordId, source: 'portal', note: 'The Member deleted their Client portal account.' }, { key: `erasure-${member.removed_at?.getTime() ?? 0}` });
      if (!made.ok) {
        if (made.error.code === 'unknown_tool') return nothing('Erasure requests are not composed here.');
        throw new ToolError(made.error);
      }
      return { contactId: input.recordId, filed: true, skipped: null };
    },
  });

  const preview = recordTool({
    name: 'memberships.members.delete-self.preview',
    title: 'What deleting my portal account ends',
    description:
      "A signed-in Member, before confirming the deletion of their portal account: the recurring payments for this portal's Offers that are cancelled with it (ending), and what the business keeps and why.",
    input: z.object({}),
    output: z.object({ ending: z.array(Ending), kept: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = context.tenant.principal.id;
      if (!isMember(await memberRow(db, place, contactId))) throw new ToolError({ code: 'unauthenticated', message: 'There is no portal account to delete here.' });
      const held = await entitlementsOf(db, place, { contactIds: [contactId], unendedOnly: true });
      return { ending: await paymentsOf(db, place, held), kept: KEPT_AFTER_DELETION };
    },
  });

  const endPayments = recordTool({
    name: 'memberships.deletions.end-payments',
    title: "End a deleted portal account's payments",
    description:
      "The platform's own job: once a Member deleted their own portal account, cancels at once the recurring payments for this portal's Offers their account held, so nothing more is charged; one cancelled already stays as it is.",
    input: EventJobInput,
    output: z.object({ cancelled: z.array(Id), skipped: z.string().nullable() }),
    tables: ['payments.subscriptions'],
    actionClass: 'compensatable',
    undo: { none: 'A cancelled payment is started again by the business, or the Offer is bought again.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'delete' },
    copy: MEMBER_DATA,
    onEvents: [DELETED_SELF],
    platformCalls: ['payments.subscriptions.cancel'],
    examples: [{ eventId: EXAMPLE_ID, type: DELETED_SELF, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { cancelled: [], skipped });
      if (input.recordKind !== 'contact' || input.recordId === null) return nothing('The event names no Contact.');
      await holdRecords(db, place, [input.recordId]);
      const member = await memberRow(db, place, input.recordId);
      if (member?.status !== 'deleted') return nothing('They did not delete their portal account.');
      const ended = (await entitlementsOf(db, place, { contactIds: [input.recordId] })).filter((e) => e.ended_reason === 'deleted');
      const cancelled: string[] = [];
      for (const p of await paymentsOf(db, place, ended)) {
        const done = await context.tools.call('payments.subscriptions.cancel', { id: p.subscriptionId, at: 'now' });
        if (!done.ok) {
          if (done.error.code === 'not_found') continue;
          throw new ToolError(done.error);
        }
        if ((done.data as { status?: string }).status === 'cancelled') cancelled.push(p.subscriptionId);
      }
      if (!context.activity.recorded) return nothing('No recurring payment was left to cancel.');
      return { cancelled, skipped: null };
    },
  });

  return [deleteSelf, code, preview, list, decide, declined, confirm, file, endPayments];
}
