// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { EXAMPLE_ID, MOVED_SINCE, dbOf, holdRecords, kept, one, placeOf, recordTool, standardValues, takeAgain, type Place } from '@mados/record-core';
import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { lockSignIn } from '@mados/identity';
import { EventJobInput, ToolError, defineAttemptLimit, notAGuess, proofSecret, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { emailHolder, isMember, keepInvitedEmail, liveMember, logMember, memberRow, putMember } from '../members.ts';
import { PORTAL_TOKEN, portalBySlug, portalOfPlace, PORTAL_URL_CALLS, portalUrl, type Portal } from '../portal.ts';
import { MEMBERSHIPS, MEMBER_DATA } from '../store.ts';
import { Id, requireContacts } from './common.ts';
import { businessName } from './portal.ts';

export interface PortalSignIn {
  accountId: string;
  portalId: string;
  brandId: string;
}

export interface MemberPasswords {
  setPassword(portal: PortalSignIn, email: string, password: string): Promise<{ subject: string }>;
  checkPassword(portal: PortalSignIn, email: string, password: string): Promise<string | null>;
  endSessions(account: { accountId: string }, subject: string): Promise<void>;
  finishSignIn?(portal: PortalSignIn, authRequest: string, email: string, proof?: 'link'): Promise<{ callbackUrl: string } | null>;
}

export async function portalSignIn(db: ClientBase, place: Place, portalId: string): Promise<PortalSignIn> {
  const sub = await one<{ brand_id: string }>(db, 'SELECT brand_id FROM sub_accounts WHERE account_id = $1 AND id = $2', [place.accountId, place.subAccountId]);
  return { accountId: place.accountId, portalId, brandId: sub?.brand_id ?? '' };
}

export const LINK_REQUESTED = 'memberships.link.requested';
export const LINK_KIND = 'membership-link';
export const PAUSED = 'memberships.sign-in.paused';
export const PAUSE_NOTICE_TOOL = 'memberships.links.notice';

const LIFETIME: Readonly<Record<'invite' | 'sign-in' | 'reset' | 'delete', number>> = { invite: 7 * 86_400_000, 'sign-in': 15 * 60_000, reset: 60 * 60_000, delete: 15 * 60_000 };
const PAUSED_MESSAGE = 'Too many attempts: sign-in is paused for a while. Try again later, or send yourself a sign-in link.';
export const SIGN_IN_EMAIL = defineAttemptLimit({
  name: 'memberships.sign-in.email',
  per: 'place',
  rule: { slowAfter: 5, pauseAfter: 10, pauseMs: 15 * 60_000, quietMs: 365 * 86_400_000 },
  past: 'refuse',
  onPass: 'reset',
  message: PAUSED_MESSAGE,
});
const SIGN_IN_ADDRESS = defineAttemptLimit({
  name: 'memberships.sign-in.address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 50, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'give-back',
  message: PAUSED_MESSAGE,
});

const LINKS_QUIET = 'Nothing is sent past this limit, and the answer is the same.';
export const LINK_ADDRESS = defineAttemptLimit({
  name: 'memberships.links.address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'quiet',
  onPass: 'none',
  message: LINKS_QUIET,
});
export const LINK_EMAIL = defineAttemptLimit({
  name: 'memberships.links.email',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 86_400_000, quietMs: 86_400_000 },
  past: 'quiet',
  onPass: 'none',
  message: LINKS_QUIET,
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const WRONG = () => new ToolError({ code: 'unauthenticated', message: 'The email or password is wrong.' });

export async function requestLink(context: ToolContext, db: ClientBase, place: Place, contactId: string, purpose: 'invite' | 'sign-in' | 'reset' | 'delete'): Promise<string> {
  const id = uuidv7();
  await db.query('INSERT INTO membership_links (sub_account_id, account_id, id, contact_id, purpose, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    place.subAccountId,
    place.accountId,
    id,
    contactId,
    purpose,
    new Date(context.now() + LIFETIME[purpose]),
    new Date(context.now()),
  ]);
  context.activity.event({ type: LINK_REQUESTED, schemaVersion: 1, recordKind: LINK_KIND, recordId: id, data: { purpose } });
  return id;
}

const memberByEmail = (db: ClientBase, place: Place, email: string) => emailHolder(db, place, email);

async function livePortal(db: ClientBase, place: Place, slug: string): Promise<Portal> {
  const portal = await portalBySlug(db, place, slug).catch(() => null);
  if (!portal?.settings.enabled || !portal.published) throw WRONG();
  return portal;
}

function strongEnough(password: string): void {
  if (password.length < 8) throw new ToolError({ code: 'invalid_input', message: 'Choose a password of at least 8 characters.', fields: [{ path: 'newPassword', message: 'At least 8 characters.' }] });
}

async function deliverLink(context: ToolContext, linkId: string, paused: boolean) {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const nothing = (skipped: string) => kept(context, { linkId, sent: false, skipped });
  const args = [place.subAccountId, place.accountId, linkId];
  const where = 'sub_account_id = $1 AND account_id = $2 AND id = $3';
  const link = await takeAgain(db, "This link's recipient is changing. Try again.", async () => {
    const before = await one<{ contact_id: string }>(
      db,
      `SELECT contact_id FROM membership_links WHERE ${where} AND used_at IS NULL AND sent_at IS NULL AND expires_at > $4`,
      [...args, new Date(context.now())],
    );
    if (!before) return null;
    await holdRecords(db, place, [before.contact_id]);
    const locked = await one<{ id: string; contact_id: string; purpose: 'invite' | 'sign-in' | 'reset' | 'delete'; expires_at: Date; used_at: Date | null; sent_at: Date | null }>(
      db,
      `SELECT id, contact_id, purpose, expires_at, used_at, sent_at FROM membership_links WHERE ${where} FOR UPDATE`,
      args,
    );
    return locked && locked.contact_id !== before.contact_id ? MOVED_SINCE : locked;
  });
  if (!link || link.sent_at !== null || link.used_at !== null || link.expires_at.getTime() <= context.now()) return nothing('The link is gone, used, expired or sent already.');
  if (!isMember(await memberRow(db, place, link.contact_id))) return nothing('They are no longer a Member.');
  const portal = await portalOfPlace(db, place);
  const secret = randomBytes(32).toString('base64url');
  const base = (await portalUrl(context, portal)) ?? '';
  const path = link.purpose === 'invite' ? 'join' : link.purpose === 'reset' ? 'reset' : link.purpose === 'delete' ? 'delete-account' : 'sign-in';
  const url = `${base.replace(/\/$/, '')}/${path}?link=${secret}`;
  const template = link.purpose === 'invite' ? portal.settings.emails.invite : portal.settings.emails.signIn;
  const reach = (await standardValues(db, place, 'contact', [link.contact_id], ['email', 'firstName'])).get(link.contact_id) ?? {};
  const name = paused ? await businessName(context, portal) : (portal.settings.name ?? 'your portal');
  const fill = (text: string) => text.replace(/\{\{\s*link\s*\}\}/g, url).replace(/\{\{\s*portal\.name\s*\}\}/g, name);
  const subject = paused
    ? `Sign-in to ${name} is paused for a while`
    : link.purpose === 'reset'
      ? `Reset your password for ${name}`
      : link.purpose === 'delete'
        ? `Your code to delete your ${name} account`
        : fill(template.subject);
  const body = paused
    ? `There were too many wrong passwords for your address, so signing in to ${name} with a password is paused for 15 minutes. If this was you, sign in with this link instead; it works once and for 15 minutes. If it was not you, nothing was opened; you can reset your password from the sign-in page.\n\n${url}`
    : link.purpose === 'reset'
      ? `Open this link to choose a new password for ${name}. It works once and for an hour:\n\n${url}`
      : link.purpose === 'delete'
        ? `Enter this code to confirm you want to delete your ${name} account. It works once and for 15 minutes. If you did not ask for it, ignore this email.\n\n${secret}`
        : fill(template.body);
  const email = typeof reach['email'] === 'string' && reach['email'] !== '';
  const label = paused ? 'Sign in with this link' : link.purpose === 'invite' ? 'Join the portal' : link.purpose === 'reset' ? 'Choose a new password' : 'Sign in';
  const system = link.purpose === 'delete' ? {} : { action: { label, url } };
  const result = await context.tools.call(
    'conversations.send',
    { contactId: link.contact_id, channel: email ? 'email' : 'sms', ...(email ? { subject, system } : {}), body, purpose: 'informational:portal-access' },
    { key: `link-${link.id}` },
  );
  if (!result.ok) {
    if (result.error.code === 'operation_in_progress' || result.error.code === 'internal') throw new ToolError(result.error);
    return nothing(result.error.message);
  }
  const message = result.data as { status?: string; statusDetail?: string | null; statusReason?: string | null };
  if (message.status === 'blocked') return { linkId: link.id, sent: false, skipped: message.statusDetail ?? message.statusReason ?? 'The message was blocked and not sent.' };
  await db.query('UPDATE membership_links SET link_sha256 = $4, sent_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, link.id, sha256(secret), new Date(context.now())]);
  return { linkId: link.id, sent: true, skipped: null };
}

export function authTools(deps: { passwords: MemberPasswords | null }): AnyTool[] {
  const passwordsOrFail = (): MemberPasswords => {
    if (deps.passwords === null) throw new ToolError({ code: 'unauthenticated', message: 'Sign-in is not available here.' });
    return deps.passwords;
  };

  const signIn = recordTool({
    name: 'memberships.auth.sign-in',
    title: 'Sign in to the Client Portal',
    description:
      "A Member signs in to their portal: with their email and password, or with a link they got (an invite or a reset sets their password with newPassword; a sign-in link signs them in). Links work once and expire. A wrong password, an unknown address and a staff User get the same reply; repeated wrong passwords for an address slow down and then pause attempts, and the Member is told.",
    input: z.object({
      portal: z.string().min(1).max(100),
      email: z.string().max(320).optional(),
      password: proofSecret(z.string().max(1000)).optional(),
      link: z.string().min(10).max(200).optional(),
      newPassword: notAGuess(z.string().max(1000)).optional(),
      authRequest: z.string().min(1).max(200).optional(),
    }),
    output: z.object({ contactId: Id, subject: z.string(), signedIn: z.literal(true), callbackUrl: z.string().nullable() }),
    tables: ['membership_members', 'membership_links'],
    actionClass: 'irreversible',
    undo: { none: 'A sign-in cannot be undone; remove the Member to end their access.' },
    notShownOnce: ['subject'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: PORTAL_TOKEN, value: input.portal }) },
    attemptLimits: [SIGN_IN_EMAIL, SIGN_IN_ADDRESS],
    copy: MEMBER_DATA,
    examples: [{ portal: 'a5e7905efe404975a8dddcd4', email: 'ada@example.com', password: 'correct horse battery' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const portal = await livePortal(db, place, input.portal);
      const service = passwordsOrFail();
      const signIn_ = await portalSignIn(db, place, portal.id);
      const at = context.now();
      const finish = async (email: string, proof?: 'link'): Promise<string | null> => {
        if (input.authRequest === undefined) return null;
        const done = service.finishSignIn ? await (proof === undefined ? service.finishSignIn(signIn_, input.authRequest, email) : service.finishSignIn(signIn_, input.authRequest, email, proof)) : null;
        if (done === null) throw WRONG();
        return done.callbackUrl;
      };
      if (input.link !== undefined) {
        const link = await one<{ id: string; contact_id: string; purpose: 'invite' | 'sign-in' | 'reset' | 'delete'; expires_at: Date; used_at: Date | null }>(
          db,
          'SELECT id, contact_id, purpose, expires_at, used_at FROM membership_links WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 FOR UPDATE',
          [place.subAccountId, place.accountId, sha256(input.link)],
        );
        if (!link || link.used_at !== null || link.purpose === 'delete') throw new ToolError({ code: 'unauthenticated', message: 'This link does not work any more. Ask for a new one.' });
        if (link.expires_at.getTime() <= at) throw new ToolError({ code: 'unauthenticated', message: 'This link has expired. Send yourself a new one.' });
        const before = await memberRow(db, place, link.contact_id, true);
        if (!isMember(before) || before === null) throw new ToolError({ code: 'unauthenticated', message: 'This link does not work any more. Ask for a new one.' });
        const stored = (await standardValues(db, place, 'contact', [link.contact_id], ['email'])).get(link.contact_id)?.['email'];
        const email = typeof stored === 'string' ? stored.trim().toLowerCase() : '';
        let subject = before.subject;
        const choosing = link.purpose === 'invite' || link.purpose === 'reset';
        if (choosing) {
          if (input.newPassword === undefined) throw new ToolError({ code: 'invalid_input', message: 'Choose a password to finish.', fields: [{ path: 'newPassword', message: 'Required with this link.' }] });
          strongEnough(input.newPassword);
          if (email === '') {
            throw new ToolError({ code: 'invalid_input', message: 'A password signs in with an email, and your details hold none. Ask the business to add your email, then open a new link.', fields: [{ path: 'link', message: 'No email to sign in with.' }] });
          }
          if (before.subject === null && before.invited_email !== email) {
            throw new ToolError({ code: 'unauthenticated', message: 'Your email is not the one this invite was for. Ask the business to send you a new invite.' });
          }
          await lockSignIn(db, place.accountId, email, `members:${place.subAccountId}`);
          if ((await emailHolder(db, place, email, { except: link.contact_id, claimedOnly: true })) !== null) {
            throw new ToolError({ code: 'unauthenticated', message: 'This email already signs in to this portal. Sign in with its password, or send yourself a sign-in link.' });
          }
          const set = await service.setPassword(signIn_, email, input.newPassword);
          await db.query(
            `UPDATE membership_members SET subject = NULL, sign_in_email = NULL WHERE sub_account_id = $1 AND account_id = $2 AND contact_id <> $3 AND subject = $4 AND status IN ('removed', 'deleted')`,
            [place.subAccountId, place.accountId, link.contact_id, set.subject],
          );
          if (await one(db, 'SELECT 1 FROM membership_members WHERE account_id = $1 AND subject = $2 AND NOT (sub_account_id = $3 AND contact_id = $4)', [place.accountId, set.subject, place.subAccountId, link.contact_id])) {
            throw new ToolError({ code: 'unauthenticated', message: 'This email already signs in to this portal. Sign in with its password, or send yourself a sign-in link.' });
          }
          if (link.purpose === 'reset' && subject !== null) await service.endSessions({ accountId: place.accountId }, subject);
          subject = set.subject;
          if (input.authRequest !== undefined) await service.checkPassword(signIn_, email, input.newPassword);
        }
        if (subject === null) throw new ToolError({ code: 'unauthenticated', message: 'Open your invite first to choose a password.' });
        await db.query('UPDATE membership_links SET used_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, link.id, new Date(at)]);
        await db.query(
          `UPDATE membership_members SET subject = $4, permission_version = permission_version + (CASE WHEN $5 THEN 1 ELSE 0 END),
             sessions_ended_at = CASE WHEN $5 THEN $6::timestamptz ELSE sessions_ended_at END,
             sign_in_email = CASE WHEN $7 THEN $8 ELSE sign_in_email END
           WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3`,
          [place.subAccountId, place.accountId, link.contact_id, subject, link.purpose === 'reset', new Date(at), choosing, email],
        );
        const after = await putMember(db, place, link.contact_id, at, { status: 'active', invitedAt: before.invited_at, invitedBy: before.invited_by, joinedAt: before.joined_at ?? new Date(at), removedAt: null, profile: before.profile });
        logMember(context, before, after);
        context.activity.event({ type: 'memberships.signed-in', schemaVersion: 1, recordKind: 'contact', recordId: link.contact_id, data: { contactId: link.contact_id, with: link.purpose } });
        return { contactId: link.contact_id, subject, signedIn: true as const, callbackUrl: await finish(email, link.purpose === 'sign-in' ? 'link' : undefined) };
      }
      if (input.email === undefined || input.password === undefined) throw WRONG();
      const email = input.email.trim().toLowerCase();
      const address = context.clientAddress ?? null;
      const key = `${portal.id} ${email}`;
      if (address !== null) await context.attempts.count(SIGN_IN_ADDRESS, address);
      const counted = await context.attempts.count(SIGN_IN_EMAIL, key);
      const [member, subject] = await Promise.all([memberByEmail(db, place, input.email), service.checkPassword(signIn_, email, input.password)]);
      if (member === null || subject === null || member.subject !== subject) {
        const tell = 'n' in counted && counted.n === SIGN_IN_EMAIL.rule.pauseAfter && member !== null ? member.contact_id : null;
        if (tell !== null) {
          await context.attempts.tellOnce(SIGN_IN_EMAIL, key, async (own) => {
            const linkId = uuidv7();
            await own.query("INSERT INTO membership_links (sub_account_id, account_id, id, contact_id, purpose, expires_at, created_at) VALUES ($1, $2, $3, $4, 'sign-in', $5, $6)", [
              place.subAccountId,
              place.accountId,
              linkId,
              tell,
              new Date(at + LIFETIME['sign-in']),
              new Date(at),
            ]);
            await scheduleEvent(own, { key: `${PAUSED}:${linkId}`, type: PAUSED, recordKind: LINK_KIND, recordId: linkId, at: new Date(at), now: at, tool: PAUSE_NOTICE_TOOL });
          });
        }
        throw WRONG();
      }
      await context.attempts.passed(SIGN_IN_EMAIL, key);
      if (address !== null) await context.attempts.passed(SIGN_IN_ADDRESS, address);
      const before = await liveMember(db, place, member.contact_id, true);
      if (before.status === 'invited' || before.joined_at === null) {
        const after = await putMember(db, place, member.contact_id, at, { status: 'active', invitedAt: before.invited_at, invitedBy: before.invited_by, joinedAt: before.joined_at ?? new Date(at), removedAt: null, profile: before.profile });
        logMember(context, before, after);
      }
      context.activity.event({ type: 'memberships.signed-in', schemaVersion: 1, recordKind: 'contact', recordId: member.contact_id, data: { contactId: member.contact_id, with: 'password' } });
      return { contactId: member.contact_id, subject, signedIn: true as const, callbackUrl: await finish(input.email.trim().toLowerCase()) };
    },
  });

  const linkTool = (purpose: 'sign-in' | 'reset', name: string, title: string, description: string) =>
    recordTool({
      name,
      title,
      description,
      input: z.object({ portal: z.string().min(1).max(100), email: z.string().max(320) }),
      output: z.object({ requested: z.literal(true) }),
      tables: ['membership_links'],
      actionClass: 'irreversible',
      undo: { none: 'A link sent cannot be called back; it expires by itself.' },
      permission: { module: MEMBERSHIPS, action: 'view' },
      principals: ['visitor'],
      visitor: { token: (input) => ({ kind: PORTAL_TOKEN, value: input.portal }) },
      attemptLimits: [LINK_ADDRESS, LINK_EMAIL],
      copy: MEMBER_DATA,
      examples: [{ portal: 'a5e7905efe404975a8dddcd4', email: 'ada@example.com' }],
      handler: async (input, context) => {
        const db = dbOf(context);
        const place = placeOf(context.tenant);
        const held = async (limit: typeof LINK_ADDRESS, key: string) => 'held' in (await context.attempts.count(limit, key));
        const address = context.clientAddress ?? null;
        if ((address !== null && (await held(LINK_ADDRESS, address))) || (await held(LINK_EMAIL, input.email.trim().toLowerCase()))) return kept(context, { requested: true as const });
        const portal = await portalBySlug(db, place, input.portal).catch(() => null);
        if (!portal?.settings.enabled || !portal.published) return kept(context, { requested: true as const });
        const contactId = (await memberByEmail(db, place, input.email))?.contact_id ?? null;
        if (contactId === null) return kept(context, { requested: true as const });
        const recent = await one<{ id: string }>(db, 'SELECT id FROM membership_links WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND purpose = $4 AND created_at > $5 LIMIT 1', [
          place.subAccountId,
          place.accountId,
          contactId,
          purpose,
          new Date(context.now() - 60_000),
        ]);
        if (recent) return kept(context, { requested: true as const });
        await requestLink(context, db, place, contactId, purpose);
        return { requested: true as const };
      },
    });

  const magic = linkTool(
    'sign-in',
    'memberships.auth.magic-link',
    'Send a sign-in link',
    "Sends a Member a one-time sign-in link for their portal that works for 15 minutes, asked for on the portal with their email: the answer is the same for any address. Staff resend a Member's link with memberships.links.resend.",
  );
  const reset = linkTool(
    'reset',
    'memberships.auth.reset-password',
    'Send a password reset link',
    "Sends a Member a single-use link to set a new password for their portal, which works for an hour; using it ends their other sessions. The answer is the same for any address.",
  );

  const send = recordTool({
    name: 'memberships.links.send',
    title: 'Send a portal link',
    description:
      "The platform's own job: once an invite, a sign-in link or a reset is asked for, gives the link its secret (keeping only its SHA-256) and sends it to the Member's own stored email (or phone) through conversations.send, as an informational portal message, once per link.",
    input: EventJobInput,
    output: z.object({ linkId: Id.nullable(), sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['membership_links', 'messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    onEvents: [LINK_REQUESTED],
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: LINK_REQUESTED, recordKind: LINK_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordKind !== LINK_KIND || input.recordId === null) return kept(context, { linkId: null, sent: false, skipped: 'The event names no link.' });
      return deliverLink(context, input.recordId, false);
    },
  });

  const notice = recordTool({
    name: PAUSE_NOTICE_TOOL,
    title: 'Tell a Member sign-in is paused',
    description:
      "For the platform's timers only: once wrong passwords pause sign-in for a Member's address, emails the Member once that sign-in is paused, with a one-time sign-in link (15 minutes) to sign in instead, through conversations.send as an informational portal message.",
    input: DueEvent,
    output: z.object({ linkId: Id.nullable(), sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['membership_links', 'messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: PAUSED, recordKind: LINK_KIND, recordId: EXAMPLE_ID, data: {}, activityId: null, occurredAt: '2026-11-08T09:00:00.000Z' }],
    handler: async (input, context) => {
      if (!(await takeDue(dbOf(context), input.eventId))) return kept(context, { linkId: null, sent: false, skipped: 'Not due, or taken already.' });
      if (input.recordKind !== LINK_KIND || input.recordId === null) return kept(context, { linkId: null, sent: false, skipped: 'The event names no link.' });
      return deliverLink(context, input.recordId, true);
    },
  });

  const resend = recordTool({
    name: 'memberships.links.resend',
    title: "Resend a Member's sign-in link",
    description: "Sends a Member a new link: their invite again (7 days) while they have not chosen a password, else a one-time sign-in link (15 minutes). One a minute at most; more are kept without a second message.",
    input: z.object({ contactId: Id }),
    output: z.object({ contactId: Id, purpose: z.enum(['invite', 'sign-in']) }),
    tables: ['membership_links', 'membership_members'],
    actionClass: 'irreversible',
    undo: { none: 'A link sent cannot be called back; it expires by itself.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: MEMBER_DATA,
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await requireContacts(context, db, place, [input.contactId]);
      const member = await liveMember(db, place, input.contactId);
      const purpose = member.subject === null ? ('invite' as const) : ('sign-in' as const);
      const recent = await one<{ id: string }>(db, 'SELECT id FROM membership_links WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND purpose = $4 AND created_at > $5 LIMIT 1', [
        place.subAccountId,
        place.accountId,
        input.contactId,
        purpose,
        new Date(context.now() - 60_000),
      ]);
      if (recent) return kept(context, { contactId: input.contactId, purpose });
      if (purpose === 'invite') await keepInvitedEmail(db, place, input.contactId);
      await requestLink(context, db, place, input.contactId, purpose);
      return { contactId: input.contactId, purpose };
    },
  });

  return [signIn, magic, reset, send, notice, resend];
}
