// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { UNSET_NEUTRAL_DOMAIN, renderSystemEmail, routable, SYSTEM_EMAIL_LINK, systemEmailFieldsIn, type EmailBrand, type SystemEmailKind, type SystemEmailOverrides } from '@mados/shared';
import { appLink, fixPage, isAppPage, signClaims, uuidv7, type AnyTool, type Runtime } from '@mados/tools';
import { SnapshotRelay, type BusinessEvent, type ChangeNotice, type OutboxEvent } from '@mados/outbox';
import pg, { type Pool, type PoolClient } from 'pg';
import { ABOUT, choiceFor, recipientsOf, titled } from './notify.ts';
import { clockFor, preferencesOf, timeZoneFor } from './tools/people.ts';
import { INVITATION_LINK, PASSWORD_RESET, derivedId, hash } from './util.ts';
import { EMAIL_CONFIRM_LINK, EMAIL_CONFIRM_REQUESTED, PASSWORD_UNCHOSEN, emailUnconfirmed, signInMarked, signInUser } from './sign-in.ts';
import { queueDeliveries } from './webhooks.ts';
import type { TenantDatabase } from '@mados/db';
import { databaseNow } from '@mados/db';
import { hiddenKeys, loadFields, loggedSeen, recordNames, userAccess } from '@mados/record-core';
import { MAIL_DESCRIBED, MAIL_SUBJECT, UNSEEN_TITLE, judgedByKind, subjectPage } from './subjects.ts';
import { emailConfirmEmail, invitationEmail, notificationEmail, passwordResetEmail, signInPausedEmail, signupNotifyEmail, wordedSignInEmail, workspaceReadyEmail } from './emails.ts';

export const CONSUMER = 'platform.notifications';

export interface OutgoingEmail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  subAccountId?: string;
  headers?: Readonly<Record<string, string>>;
  attachments?: readonly { fileName: string; contentType: string; contentBase64: string }[];
  key?: string;
}

export interface MailSent {
  unconfirmed: readonly string[];
}

export function unconfirmedTo(answer: unknown, to: string): boolean {
  const listed = answer !== null && typeof answer === 'object' ? (answer as Partial<MailSent>).unconfirmed : undefined;
  return Array.isArray(listed) && listed.some((a) => typeof a === 'string' && a.trim().toLowerCase() === to.trim().toLowerCase());
}

export interface WorkerOptions {
  migrator: Pool;
  sendEmail: (email: OutgoingEmail) => Promise<unknown>;
  pollMs?: number;
  onError?: (error: unknown) => void;
  catalog?: () => readonly AnyTool[];
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sender?: (accountId: string, subAccountId: string | null, brandId?: string) => Promise<MailSender | null>;
  systemEmails?: (accountId: string, brandId: string) => Promise<SystemEmailOverrides>;
  fallbackDomain?: string;
  db?: TenantDatabase;
  linkKey?: string | Buffer;
  now?: () => number;
  runtime?: () => Runtime;
  appHost?: (place: { accountId: string; subAccountId: string }) => Promise<string | null>;
  signupNotify?: string | null;
}

export interface MailSender {
  name: string;
  address: string;
  logoUrl?: string | null;
  colour?: string;
}

export async function fromOf(options: Pick<WorkerOptions, 'sender' | 'fallbackDomain'>, client: Pool | PoolClient, accountId: string, subAccountId: string | null, brandId?: string): Promise<{ from: string; brand: string; look: EmailBrand }> {
  const brand = await brandName(client, accountId, subAccountId, brandId);
  const found = await options.sender?.(accountId, subAccountId, brandId);
  const name = found?.name ?? brand;
  const address = found?.address ?? `no-reply@${options.fallbackDomain ?? UNSET_NEUTRAL_DOMAIN}`;
  const look: EmailBrand = { name: brand === '' ? name : brand, logoUrl: found?.logoUrl ?? null, ...(found?.colour === undefined ? {} : { colour: found.colour }) };
  return { from: `${/[",<>@;:]/.test(name) ? JSON.stringify(name) : name} <${address}>`, brand, look };
}

export function unsendable(email: Pick<OutgoingEmail, 'from' | 'text' | 'html'>): string | null {
  const from = /<([^<>]*)>\s*$/.exec(email.from)?.[1] ?? email.from;
  const domain = from.slice(from.lastIndexOf('@') + 1);
  if (!routable(domain)) return `it would come from ${domain}, a domain no one can hold: set the neutral domain (MADOS_NEUTRAL_DOMAIN)`;
  for (const [, host] of `${email.text} ${email.html}`.matchAll(/https?:\/\/([^/\s"'<>?#:]+)/gi)) {
    if (host !== undefined && !routable(host)) return `a link in it points at ${host}, a host no one can hold: set the neutral domain (MADOS_NEUTRAL_DOMAIN)`;
  }
  return null;
}

export function guardedMailer(send: (email: OutgoingEmail) => Promise<unknown>): (email: OutgoingEmail) => Promise<unknown> {
  return async (email) => {
    const why = unsendable(email);
    if (why !== null) throw new Error(`Not sent: ${why}.`);
    return send({ ...email, subject: email.subject.replace(/[\r\n]+/g, ' ') });
  };
}

async function worded(options: Pick<WorkerOptions, 'systemEmails' | 'onError'>, at: { accountId: string; brandId: string; look: EmailBrand }, kind: SystemEmailKind, values: Record<string, string> & { link: string }, fallback: OutgoingEmail): Promise<OutgoingEmail> {
  if (options.systemEmails === undefined) return fallback;
  let own: SystemEmailOverrides[SystemEmailKind];
  try {
    own = (await options.systemEmails(at.accountId, at.brandId))[kind];
  } catch (error) {
    options.onError?.(error);
    return fallback;
  }
  if (own === undefined) return fallback;
  const ownSubject = own.subject !== undefined && !systemEmailFieldsIn(own.subject).includes(SYSTEM_EMAIL_LINK) ? own.subject : undefined;
  const ownBody = own.body;
  const subject = ownSubject === undefined ? '' : renderSystemEmail({ subject: ownSubject, body: '' }, values).subject;
  let next: OutgoingEmail = { ...fallback, subject: subject === '' ? fallback.subject : subject };
  if (ownBody !== undefined) {
    const body = wordedSignInEmail(at.look, kind, { subject: next.subject, body: ownBody }, values);
    if (body.text.includes(values.link)) next = { ...next, text: body.text, html: body.html };
  }
  return unsendable(next) === null ? next : fallback;
}

async function userName(client: PoolClient, accountId: string, userId: string): Promise<string> {
  const { rows } = await client.query<{ name: string }>('SELECT name FROM users WHERE account_id = $1 AND id = $2', [accountId, userId]);
  return rows[0]?.name ?? '';
}

interface OutgoingCall {
  url: string;
  body: string;
  eventId: string;
}

interface EventRow {
  event_id: string;
  account_id: string;
  sub_account_id: string | null;
  event_type: string;
  record_kind: string | null;
  record_id: string | null;
  data: Record<string, unknown>;
  activity_id?: string | null;
  created_at?: Date;
}

const IMPORT_TELLS = new Set(['platform.import.finished']);

async function raisedByImport(client: PoolClient, event: EventRow): Promise<boolean> {
  if (!event.activity_id || IMPORT_TELLS.has(event.event_type)) return false;
  const { rows } = await client.query<{ principal_kind: string }>('SELECT principal_kind FROM activity_log WHERE account_id = $1 AND id = $2', [event.account_id, event.activity_id]);
  return rows[0]?.principal_kind === 'import';
}

async function tells(client: PoolClient, event: Pick<EventRow, 'account_id' | 'sub_account_id'>): Promise<boolean> {
  if (event.sub_account_id === null) return true;
  const { rows } = await client.query<{ live: boolean }>('SELECT tenancy.sub_account_live($1, $2) AS live', [event.account_id, event.sub_account_id]);
  return rows[0]?.live === true;
}

async function subjectKind(client: PoolClient, event: EventRow, recordId: string, said: string | null): Promise<string | null> {
  if (event.sub_account_id !== null) {
    const { rows } = await client.query<{ kind: string }>('SELECT kind FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [event.sub_account_id, event.account_id, recordId]);
    if (rows[0]) return rows[0].kind;
  }
  if (said !== null) return said;
  if (recordId === event.record_id) return event.record_kind;
  const key = Object.keys(event.data).find((k) => k.length > 2 && k.endsWith('Id') && event.data[k] === recordId);
  return key === undefined ? null : key.slice(0, -2).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

const NAMED = new Set(['records.owner.assigned', 'records.follower.added', 'records.note.mentioned', 'users.invited', 'tasks.assigned', 'tasks.can-start', 'needs-attention.raised', 'payments.needs-attention', 'apps.uninstalled', 'auth.password-reset.requested', 'auth.sign-in.paused', EMAIL_CONFIRM_REQUESTED]);

function relevant(event: BusinessEvent): boolean {
  return (event.type === 'accounts.created' && typeof event.data['signupHost'] === 'string') || NAMED.has(event.type) || 'notify' in event.data || 'attention' in event.data || 'attentionResolved' in event.data;
}

function attentionOf(type: string, data: Record<string, unknown>, catalog: () => readonly AnyTool[], subAccountId: string | null): Record<string, unknown> | null {
  const attention = data['attention'];
  const str = (value: unknown) => (typeof value === 'string' ? value : '');
  if (attention !== null && typeof attention === 'object' && typeof (attention as Record<string, unknown>)['key'] === 'string') {
    const given = attention as Record<string, unknown>;
    return {
      kind: 'attention',
      title: '',
      detail: '',
      about: null,
      fix: { label: 'Open it', tool: null, input: null, url: null },
      deadline: null,
      right: { module: 'settings', action: 'manage-settings' },
      ...given,
      ...(str(given['detail']) === '' ? { detail: str(given['title']) } : {}),
    };
  }
  if (type === 'needs-attention.raised' && str(data['title']) !== '') {
    const about = data['about'] !== null && typeof data['about'] === 'object' ? (data['about'] as Record<string, unknown>) : null;
    const fix = data['fix'] !== null && typeof data['fix'] === 'object' ? (data['fix'] as Record<string, unknown>) : { label: 'Open it', tool: null, input: null, url: null };
    const tool = catalog().find((t) => t.name === fix['tool']);
    const given = data['right'] !== null && typeof data['right'] === 'object' ? (data['right'] as Record<string, unknown>) : null;
    const right = given && str(given['module']) !== '' && str(given['action']) !== '' ? { module: str(given['module']), action: str(given['action']) } : tool ? { module: tool.permission.module, action: tool.permission.action } : { module: 'settings', action: 'manage-settings' };
    return { key: `${str(data['kind'])}:${str(about?.['kind'])}:${str(about?.['id'])}`, kind: str(data['kind']) || 'attention', title: str(data['title']), detail: str(data['detail']), about, fix, right, ...(str(data['othersSee']) !== '' ? { othersSee: str(data['othersSee']) } : {}) };
  }
  if (type === 'payments.needs-attention' && str(data['message']) !== '') {
    const about = str(data['paymentAccountId']) !== '' ? { kind: 'payment-account', id: str(data['paymentAccountId']) } : str(data['paymentId']) !== '' ? { kind: 'payment', id: str(data['paymentId']) } : null;
    return {
      key: `payments:${about?.kind ?? ''}:${about?.id ?? ''}`,
      kind: 'payments',
      title: about?.kind === 'payment' ? 'A payment failed' : 'The payment provider needs more details',
      detail: str(data['message']),
      about,
      fix: { label: 'Open payment settings', tool: null, input: null, url: fixPage(subAccountId, 'settings/payment-accounts') },
      right: { module: 'payments', action: 'manage-settings' },
    };
  }
  return null;
}

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}


async function brandName(client: Pool | PoolClient, accountId: string, subAccountId: string | null, brandId?: string): Promise<string> {
  const { rows } =
    brandId !== undefined
      ? await client.query<{ name: string }>('SELECT name FROM brands WHERE account_id = $1 AND id = $2', [accountId, brandId])
      : subAccountId === null
      ? await client.query<{ name: string }>('SELECT name FROM brands WHERE account_id = $1 ORDER BY is_default DESC, created_at LIMIT 1', [accountId])
      : await client.query<{ name: string }>('SELECT b.name FROM sub_accounts s JOIN brands b ON b.account_id = s.account_id AND b.id = s.brand_id WHERE s.id = $1', [subAccountId]);
  return rows[0]?.name ?? '';
}

async function signupNotice(client: PoolClient, event: EventRow, options: WorkerOptions, to: string): Promise<OutgoingEmail> {
  const data = event.data;
  const said = (key: string): string => {
    const value = data[key];
    return typeof value === 'string' && value !== '' ? value : 'not given';
  };
  const { rows } = await client.query<{ name: string; email: string }>('SELECT name, email FROM users WHERE account_id = $1 AND id = $2', [event.account_id, data['ownerUserId']]);
  const owner = rows[0];
  const business = await brandName(client, event.account_id, null, String(data['brandId']));
  const { from, look } = await fromOf(options, client, String(data['installAccountId']), null);
  const emailFrom = ({ google: 'Google', microsoft: 'Microsoft', apple: 'Apple' } as Record<string, string>)[said('emailFrom')] ?? said('emailFrom');
  return {
    from,
    to: [to],
    ...signupNotifyEmail(look, {
      business,
      rows: [
        ['Business', business],
        ['Account', data['kind'] === 'single-business' ? 'single business' : data['kind'] === 'agency' ? 'agency' : 'not given'],
        ['Plan', `${said('planId')}, by the ${said('interval')}`],
        ['Owner', `${owner?.name ?? 'not found'} <${owner?.email ?? 'not found'}>`],
        ['Email from', emailFrom],
        ['Country', said('country')],
        ['Currency', said('currency')],
        ['Time zone', said('timeZone')],
        ['Brand host', said('signupHost')],
        ['Time', `${(event.created_at ?? new Date((options.now ?? Date.now)())).toISOString().slice(0, 16).replace('T', ' ')} UTC`],
      ],
    }),
  };
}

async function confirmationMail(options: WorkerOptions, client: PoolClient, linkKey: string | Buffer, at: { accountId: string; brandId: string; host: string }, user: { id: string; email: string }): Promise<OutgoingEmail> {
  const token = signClaims(linkKey, { k: EMAIL_CONFIRM_LINK, u: user.id, b: at.brandId, h: at.host, x: (options.now ?? Date.now)() + 365 * 86_400_000 });
  const { from, look } = await fromOf(options, client, at.accountId, null, at.brandId);
  return { from, to: [user.email], ...emailConfirmEmail(look, { link: appLink(at.host, `/auth/email/confirm?token=${token}`) }) };
}

async function apply(client: PoolClient, event: EventRow, options: WorkerOptions, calls: OutgoingCall[] = []): Promise<OutgoingEmail[]> {
  const catalog = options.catalog ?? (() => []);
  const mail: OutgoingEmail[] = [];
  const { rowCount } = await client.query(
    'INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
    [CONSUMER, event.event_id, event.account_id, event.sub_account_id],
  );
  if (rowCount === 0) return mail;
  const data = event.data;
  if (event.event_type === 'accounts.created' && data['madeBy'] === 'signup' && typeof data['signupHost'] === 'string' && typeof data['brandId'] === 'string' && typeof data['ownerUserId'] === 'string' && typeof data['installAccountId'] === 'string') {
    const user = await signInUser(client, { accountId: event.account_id, brandId: data['brandId'] }, { userId: data['ownerUserId'] });
    if (user) {
      const { from, look } = await fromOf(options, client, data['installAccountId'], null);
      const brand = await brandName(client, event.account_id, null, data['brandId']);
      const link = appLink(data['signupHost'], '/sign-in');
      mail.push({ from, to: [user.email], ...workspaceReadyEmail(look, { workspace: brand, link }) });
    }
    if (options.signupNotify) mail.push(await signupNotice(client, event, options, options.signupNotify));
  }
  const recipients = (await raisedByImport(client, event)) || !(await tells(client, event)) ? null : recipientsOf(event.event_type, data, event.record_id);
  if (recipients) {
    const recordKind = recipients.recordId === null ? null : await subjectKind(client, event, recipients.recordId, recipients.recordKind);
    for (const userId of [...new Set(recipients.userIds)]) {
      const active = await client.query('SELECT 1 FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [event.account_id, userId]);
      if (active.rowCount === 0) continue;
      const choice = await choiceFor(client, event.account_id, event.sub_account_id, userId, recipients.kind);
      const body = recipients.body24h !== null && (await clockFor(client, event.account_id, userId, event.sub_account_id)) === '24h' ? recipients.body24h : recipients.body;
      await client.query(
        `INSERT INTO platform_inbox (account_id, id, sub_account_id, user_id, kind, record_id, record_kind, title, body, source_event, in_app)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
        [event.account_id, uuidv7(), event.sub_account_id, userId, recipients.kind, recipients.recordId, recordKind, recipients.title, body, event.event_id, choice.inApp],
      );
    }
  }
  const item = attentionOf(event.event_type, data, catalog, event.sub_account_id);
  if (item) {
    const id = derivedId('attention', event.account_id, event.sub_account_id ?? '', String(item['key']));
    await client.query(
      `INSERT INTO platform_attention (account_id, id, sub_account_id, data) VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (account_id, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [event.account_id, id, event.sub_account_id, JSON.stringify({ about: null, deadline: null, right: { module: 'settings', action: 'manage-settings' }, ...item })],
    );
  }
  if (typeof data['attentionResolved'] === 'string') {
    const id = derivedId('attention', event.account_id, event.sub_account_id ?? '', data['attentionResolved']);
    await client.query(
      'DELETE FROM platform_attention WHERE account_id = $1 AND id = $2',
      [event.account_id, id],
    );
  }
  if (event.event_type === 'apps.uninstalled' && typeof data['developerAppId'] === 'string') {
    const { rows } = await client.query<{ url: string | null }>(
      `SELECT d.data->>'uninstallUrl' AS url FROM platform_objects d
        WHERE d.kind = 'developer-app' AND d.id::text = $2 AND d.deleted_at IS NULL
          AND d.account_id = coalesce(
            (SELECT (a.data->>'developerAccountId')::uuid FROM platform_objects a
              WHERE a.account_id = $1 AND a.kind = 'app' AND a.id::text = $3 AND a.data->>'kind' = 'marketplace'
                AND a.data->>'developerAppId' = $2 AND jsonb_typeof(a.data->'developerAccountId') = 'string'),
            $1)`,
      [event.account_id, data['developerAppId'], typeof data['appId'] === 'string' ? data['appId'] : ''],
    );
    const url = rows[0]?.url;
    if (url) {
      calls.push({
        url,
        eventId: event.event_id,
        body: JSON.stringify({ type: 'app.uninstalled', appId: data['appId'] ?? null, developerAppId: data['developerAppId'], accountId: event.account_id, subAccountId: event.sub_account_id, at: new Date((options.now ?? Date.now)()).toISOString() }),
      });
    }
  }
  const invitation =
    event.event_type === 'users.invited' && typeof data['invitationId'] === 'string'
      ? await client.query<{ brand_id: string; place: string | null; built_in: string | null; role: string | null }>(
          `SELECT o.data->>'brandId' AS brand_id, s.name AS place, o.data->'role'->>'builtIn' AS built_in, r.name AS role
             FROM platform_objects o
             LEFT JOIN sub_accounts s ON s.account_id = o.account_id AND s.id = o.sub_account_id
             LEFT JOIN roles r ON r.account_id = o.account_id AND r.id::text = o.data->'role'->>'roleId'
            WHERE o.account_id = $1 AND o.id = $2 AND o.kind = 'invitation' AND o.deleted_at IS NULL AND o.data->>'status' = 'waiting'`,
          [event.account_id, data['invitationId']],
        )
      : null;
  const invited = invitation?.rows[0];
  if (invited && options.linkKey !== undefined && typeof data['email'] === 'string') {
    const { rows: hosts } = await client.query<{ host: string; live: boolean }>(
      `SELECT h.host, h.removed_at IS NULL AS live FROM identity.hosts h WHERE h.account_id = $1 AND h.brand_id = $2 AND h.kind = 'app'
        ORDER BY (h.removed_at IS NULL) DESC, h.host = $3 DESC, h.created_at, h.host LIMIT 1`,
      [event.account_id, invited.brand_id, typeof data['host'] === 'string' ? data['host'] : ''],
    );
    const recorded = hosts[0];
    let host: string | undefined;
    if (recorded?.live) host = recorded.host;
    else if (!recorded && typeof data['host'] === 'string') host = data['host'];
    const { from, brand, look } = await fromOf(options, client, event.account_id, event.sub_account_id, invited.brand_id);
    if (host !== undefined) {
      const secret = randomBytes(32).toString('base64url');
      await client.query(
        `UPDATE platform_objects SET data = data || jsonb_build_object('linkHash', $3::text)
          WHERE account_id = $1 AND id = $2 AND kind = 'invitation' AND deleted_at IS NULL AND data->>'status' = 'waiting'`,
        [event.account_id, data['invitationId'], hash(secret)],
      );
      const token = signClaims(options.linkKey, { k: INVITATION_LINK, i: data['invitationId'], h: host, b: invited.brand_id, s: secret });
      const link = appLink(host, `/auth/invitations/open?token=${token}`);
      const roleName = invited.role ?? (invited.built_in ? `${invited.built_in.charAt(0).toUpperCase()}${invited.built_in.slice(1)}` : null);
      const where = invited.place === null ? brand : `${invited.place} on ${brand}`;
      mail.push(
        await worded(
          options,
          { accountId: event.account_id, brandId: invited.brand_id, look },
          'invitation',
          { 'brand.name': brand, 'sub_account.name': invited.place ?? brand, 'place.name': where, 'role.name': roleName ?? '', 'user.email': data['email'], link },
          {
            from,
            to: [data['email']],
            ...invitationEmail(look, { place: invited.place, where, role: roleName, link }),
            ...(event.sub_account_id === null ? {} : { subAccountId: event.sub_account_id }),
          },
        ),
      );
    }
  }
  if (event.event_type === 'auth.password-reset.requested' && options.linkKey !== undefined && typeof data['emailHash'] === 'string' && typeof data['host'] === 'string' && typeof data['brandId'] === 'string') {
    const { rows: brands } = await client.query<{ brand: string }>(
      `SELECT b.name AS brand FROM brands b JOIN identity.host_brand($3) h ON h.account_id = b.account_id AND h.brand_id = b.id WHERE b.account_id = $1 AND b.id = $2`,
      [event.account_id, data['brandId'], data['host']],
    );
    const brand = brands[0]?.brand;
    const found = brand === undefined ? null : await signInUser(client, { accountId: event.account_id, brandId: data['brandId'] }, { emailHash: data['emailHash'] });
    const unconfirmed = found !== null && (await emailUnconfirmed(client, event.account_id, found.id));
    if (found && brand !== undefined && unconfirmed && (await signInMarked(client, event.account_id, found.id, PASSWORD_UNCHOSEN))) {
      mail.push(await confirmationMail(options, client, options.linkKey, { accountId: event.account_id, brandId: data['brandId'], host: data['host'] }, found));
    }
    const user = found && brand !== undefined && !unconfirmed ? { ...found, brand } : null;
    if (user) {
      const token = signClaims(options.linkKey, { k: PASSWORD_RESET, u: user.id, v: user.permissionVersion, b: data['brandId'], h: data['host'], x: (options.now ?? Date.now)() + 3_600_000 });
      const link = appLink(String(data['host']), `/auth/password-reset/open?token=${token}`);
      const { from, look } = await fromOf(options, client, event.account_id, null, typeof data['brandId'] === 'string' ? data['brandId'] : undefined);
      mail.push(
        await worded(
          options,
          { accountId: event.account_id, brandId: data['brandId'], look },
          'password-reset',
          { 'brand.name': user.brand, 'user.name': await userName(client, event.account_id, user.id), 'user.email': user.email, link },
          { from, to: [user.email], ...passwordResetEmail({ ...look, name: user.brand }, { link }) },
        ),
      );
    }
  }
  if (event.event_type === EMAIL_CONFIRM_REQUESTED && options.linkKey !== undefined && typeof data['userId'] === 'string' && typeof data['host'] === 'string' && typeof data['brandId'] === 'string') {
    const user = await signInUser(client, { accountId: event.account_id, brandId: data['brandId'] }, { userId: data['userId'] });
    if (user && (await emailUnconfirmed(client, event.account_id, user.id))) mail.push(await confirmationMail(options, client, options.linkKey, { accountId: event.account_id, brandId: data['brandId'], host: data['host'] }, user));
  }
  if (event.event_type === 'auth.sign-in.paused' && options.linkKey !== undefined && typeof data['emailHash'] === 'string' && typeof data['host'] === 'string' && typeof data['brandId'] === 'string') {
    const { rows: brands } = await client.query<{ brand: string }>(
      `SELECT b.name AS brand FROM brands b JOIN identity.host_brand($3) h ON h.account_id = b.account_id AND h.brand_id = b.id WHERE b.account_id = $1 AND b.id = $2`,
      [event.account_id, data['brandId'], data['host']],
    );
    const brand = brands[0]?.brand;
    const found = brand === undefined ? null : await signInUser(client, { accountId: event.account_id, brandId: data['brandId'] }, { emailHash: data['emailHash'] });
    const user = found && !(await emailUnconfirmed(client, event.account_id, found.id)) ? found : null;
    if (user && brand !== undefined) {
      const minutes = typeof data['minutes'] === 'number' ? data['minutes'] : 15;
      const token = signClaims(options.linkKey, { k: PASSWORD_RESET, u: user.id, v: user.permissionVersion, b: data['brandId'], h: data['host'], x: (options.now ?? Date.now)() + 3_600_000 });
      const link = appLink(String(data['host']), `/auth/password-reset/open?token=${token}`);
      const { from, look } = await fromOf(options, client, event.account_id, null, typeof data['brandId'] === 'string' ? data['brandId'] : undefined);
      mail.push(
        await worded(
          options,
          { accountId: event.account_id, brandId: data['brandId'], look },
          'sign-in-paused',
          { 'brand.name': brand, 'user.name': await userName(client, event.account_id, user.id), 'user.email': user.email, minutes: String(minutes), link },
          { from, to: [user.email], ...signInPausedEmail({ ...look, name: brand }, { minutes, link }) },
        ),
      );
    }
  }
  return mail;
}

interface ChangeRow {
  event_id: string;
  account_id: string;
  sub_account_id: string;
  record_kind: string;
  record_id: string;
  activity_id: string;
}

const QUIET = /(Id|Ids|At)$|^(version|type|sharedState)$/;
const WORDS: Readonly<Record<string, string>> = { firstName: 'First name', lastName: 'Last name', companyName: 'Company', dateOfBirth: 'Date of birth', timeZone: 'Time zone' };

function wordsFor(key: string): string {
  return WORDS[key] ?? key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
}

async function applyChange(client: PoolClient, event: ChangeRow): Promise<void> {
  const { rowCount } = await client.query(
    'INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
    [CONSUMER, event.event_id, event.account_id, event.sub_account_id],
  );
  if (rowCount === 0) return;
  const { rows: lines } = await client.query<{ before: Record<string, unknown> | null; after: Record<string, unknown> | null; principal_kind: string; principal_id: string; on_behalf_of: string | null }>(
    `SELECT l.before, l.after, e.principal_kind, e.principal_id, e.on_behalf_of FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
     WHERE l.account_id = $1 AND l.entry_id = $2 AND l.record_id = $3 ORDER BY l.line`,
    [event.account_id, event.activity_id, event.record_id],
  );
  const changed: { key: string; text: string }[] = [];
  for (const line of lines) {
    if (line.before === null || line.after === null || line.after['deletedAt'] || line.after['erased']) continue;
    for (const [key, value] of Object.entries(line.after)) {
      if (QUIET.test(key) || (value !== null && typeof value === 'object')) continue;
      if (JSON.stringify(line.before[key] ?? null) === JSON.stringify(value ?? null)) continue;
      changed.push({ key, text: value === null || value === '' ? `${wordsFor(key)} cleared` : `${wordsFor(key)}: ${typeof value === 'string' ? value : JSON.stringify(value)}` });
    }
  }
  const first = lines[0];
  if (!first || changed.length === 0 || !(await tells(client, event))) return;
  const actors = new Set([first.principal_id, first.on_behalf_of].filter((id): id is string => id !== null));
  const { rows: followers } = await client.query<{ user_id: string }>(
    `SELECT f.user_id FROM record_followers f JOIN users u ON u.account_id = f.account_id AND u.id = f.user_id AND u.deactivated_at IS NULL
     WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.record_id = $3`,
    [event.sub_account_id, event.account_id, event.record_id],
  );
  const place = { subAccountId: event.sub_account_id, accountId: event.account_id };
  const fields = followers.length > 0 ? await loadFields(client, place, event.record_kind) : [];
  for (const { user_id: userId } of followers) {
    if (actors.has(userId)) continue;
    const access = await userAccess(client, place, userId);
    if (access === null) continue;
    const hidden = hiddenKeys(fields, access.visibility);
    const shown = loggedSeen(event.record_kind, Object.fromEntries(changed.map((c) => [c.key, true])), hidden);
    const seen = [...new Set(changed.filter((c) => !hidden.has(c.key) && Object.hasOwn(shown, c.key)).map((c) => c.text))];
    if (seen.length === 0) continue;
    const choice = await choiceFor(client, event.account_id, event.sub_account_id, userId, 'record.changed');
    await client.query(
      `INSERT INTO platform_inbox (account_id, id, sub_account_id, user_id, kind, record_id, record_kind, title, body, source_event, in_app)
       VALUES ($1, $2, $3, $4, 'record.changed', $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
      [event.account_id, uuidv7(), event.sub_account_id, userId, event.record_id, event.record_kind, `${ABOUT} changed`, seen.join('; ').slice(0, 500), event.event_id, choice.inApp],
    );
  }
}

interface PendingRow {
  id: string;
  account_id: string;
  sub_account_id: string | null;
  user_id: string;
  kind: string;
  record_id: string | null;
  record_kind: string | null;
  title: string;
  body: string;
}

const mailerIn = (n: PendingRow & { sub_account_id: string }) => ({
  tenant: { accountId: n.account_id, subAccountId: n.sub_account_id, principal: { kind: 'system' as const, id: 'platform.mailer' }, permissionVersion: 1 },
  surface: 'workflow' as const,
});

async function subjectFor(options: WorkerOptions, n: PendingRow): Promise<{ name: string | null; seen: boolean } | 'unseen'> {
  if (n.sub_account_id === null || n.record_id === null) return { name: null, seen: false };
  if (options.runtime) {
    const result = await options.runtime().run(MAIL_SUBJECT, { userId: n.user_id, recordId: n.record_id, recordKind: n.record_kind }, mailerIn({ ...n, sub_account_id: n.sub_account_id }));
    if (!result.ok) {
      options.onError?.(new Error(`${MAIL_SUBJECT} in ${n.sub_account_id}: ${result.error.code} ${result.error.message}`));
      return 'unseen';
    }
    const answer = result.data as { seen: 'named' | 'unseen' | 'kept'; name: string | null };
    return answer.seen === 'unseen' ? 'unseen' : { name: answer.name, seen: answer.seen === 'named' };
  }
  if (judgedByKind(n.record_kind)) return 'unseen';
  const db = options.migrator as unknown as PoolClient;
  const access = await userAccess(db, { subAccountId: n.sub_account_id, accountId: n.account_id }, n.user_id);
  if (access === null) return 'unseen';
  return { name: (await recordNames(db, n.sub_account_id, [n.record_id], access.visibility)).get(n.record_id) ?? null, seen: false };
}

interface Described {
  title: string;
  rows: { label: string; value: string }[];
  page: string | null;
}

async function describedFor(options: WorkerOptions, n: PendingRow): Promise<Described | 'unseen' | null> {
  const tool = n.record_kind !== null && Object.hasOwn(MAIL_DESCRIBED, n.record_kind) ? MAIL_DESCRIBED[n.record_kind] : undefined;
  if (tool === undefined || n.sub_account_id === null || n.record_id === null) return null;
  if (!options.runtime) return 'unseen';
  try {
    const db = options.migrator as unknown as PoolClient;
    const timeZone = await timeZoneFor(db, n.account_id, n.user_id, n.sub_account_id);
    const clock = await clockFor(db, n.account_id, n.user_id, n.sub_account_id);
    const result = await options.runtime().run(tool, { userId: n.user_id, id: n.record_id, title: n.title, timeZone, clock }, mailerIn({ ...n, sub_account_id: n.sub_account_id }));
    if (!result.ok) {
      options.onError?.(new Error(`${tool} in ${n.sub_account_id}: ${result.error.code} ${result.error.message}`));
      return 'unseen';
    }
    const answer = result.data as Described & { seen: boolean };
    return answer.seen ? { title: answer.title, rows: answer.rows, page: answer.page } : 'unseen';
  } catch (err) {
    options.onError?.(err);
    return 'unseen';
  }
}

async function pageLink(options: WorkerOptions, n: PendingRow, page: string | null): Promise<string | null> {
  if (page === null || n.sub_account_id === null || !options.appHost || !isAppPage(page)) return null;
  try {
    const host = await options.appHost({ accountId: n.account_id, subAccountId: n.sub_account_id });
    return host === null || !routable(host) ? null : appLink(host, page);
  } catch (err) {
    options.onError?.(err);
    return null;
  }
}

const URGENT_KINDS: ReadonlySet<string> = new Set(['emergency-call']);

async function urgentMailFailed(migrator: Pool, n: PendingRow, reason: string, unconfirmed = false): Promise<void> {
  const key = `urgent-mail-failed:${n.id}`;
  const id = derivedId('attention', n.account_id, n.sub_account_id ?? '', key);
  const item = {
    key,
    kind: 'urgent-email-failed',
    title: unconfirmed ? `The email "${n.title}" may not have arrived` : `The email "${n.title}" could not be sent`,
    detail: unconfirmed
      ? `The email provider gave no answer for the email "${n.title}", so it may not have arrived; it is not sent again, as it may have. It still shows in the app's Notifications. Check the 911 email contacts and the email provider.`
      : `The email for "${n.title}" failed: ${reason}. It still shows in the app's Notifications. Check the 911 email contacts and the email provider.`,
    about: null,
    fix: { label: 'Check the 911 email contacts', tool: null, input: null, url: null },
    deadline: null,
    right: { module: 'phone', action: 'manage-settings' },
  };
  await migrator.query(
    `INSERT INTO platform_attention (account_id, id, sub_account_id, data) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (account_id, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [n.account_id, id, n.sub_account_id, JSON.stringify(item)],
  );
}

async function mailNotifications(options: WorkerOptions): Promise<void> {
  const claimed = await inTransaction(options.migrator, async (client) => {
    const { rows } = await client.query<PendingRow>(
      `SELECT n.id, n.account_id, n.sub_account_id, n.user_id, n.kind, n.record_id, n.record_kind, n.title, n.body FROM (
         SELECT id, account_id, sub_account_id, user_id, kind, record_id, record_kind, title, body, created_at FROM platform_notifications
         UNION ALL SELECT id, account_id, sub_account_id, user_id, kind, record_id, record_kind, title, body, created_at FROM platform_inbox) n
       WHERE n.created_at >= now() - interval '1 day'
         AND NOT EXISTS (SELECT 1 FROM platform_mail_log m WHERE m.account_id = n.account_id AND m.notification_id = n.id)
       ORDER BY n.created_at LIMIT 50`,
    );
    const mine: PendingRow[] = [];
    for (const n of rows) {
      const won = await client.query(`INSERT INTO platform_mail_log (account_id, notification_id, sub_account_id, result) VALUES ($1, $2, $3, 'claimed') ON CONFLICT DO NOTHING`, [n.account_id, n.id, n.sub_account_id]);
      if ((won.rowCount ?? 0) === 1) mine.push(n);
    }
    return mine;
  });
  for (const claim of claimed) {
    let n = claim;
    let result = 'not-wanted';
    try {
      const choice = await choiceFor(options.migrator as unknown as PoolClient, n.account_id, n.sub_account_id, n.user_id, n.kind);
      if (choice.email) {
        const user = await options.migrator.query<{ email: string }>('SELECT email FROM users WHERE account_id = $1 AND id = $2 AND deactivated_at IS NULL', [n.account_id, n.user_id]);
        const to = user.rows[0]?.email;
        if (to) {
          const about = await subjectFor(options, n);
          let rows: Described['rows'] = [];
          let page: string | null = null;
          if (about === 'unseen') n = { ...n, title: n.title.includes(ABOUT) ? titled(n.title, null) : UNSEEN_TITLE, body: '' };
          else {
            if (n.title.includes(ABOUT)) n = { ...n, title: titled(n.title, about.name) };
            const described = await describedFor(options, n);
            if (described === 'unseen') n = { ...n, body: '' };
            else if (described !== null) {
              n = { ...n, title: described.title };
              rows = described.rows;
              page = described.page;
            } else if (about.seen && n.sub_account_id !== null && n.record_id !== null) page = subjectPage(n.record_kind, n.sub_account_id, n.record_id);
          }
          const link = await pageLink(options, n, page);
          const { from, look } = await fromOf(options, options.migrator, n.account_id, n.sub_account_id);
          const language = (await preferencesOf(options.migrator as unknown as PoolClient, n.account_id, n.user_id)).language;
          const answer = await options.sendEmail({
            from,
            to: [to],
            ...notificationEmail(look, { title: n.title, body: n.body, lang: language, rows, link }),
            ...(n.sub_account_id === null ? {} : { subAccountId: n.sub_account_id }),
          });
          result = 'sent';
          if (unconfirmedTo(answer, to)) {
            result = 'sent, unconfirmed: the email provider gave no answer';
            if (URGENT_KINDS.has(n.kind)) await urgentMailFailed(options.migrator, n, 'the email provider gave no answer', true);
          }
        }
      }
    } catch (err) {
      result = `failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200);
      if (URGENT_KINDS.has(n.kind)) await urgentMailFailed(options.migrator, n, err instanceof Error ? err.message : String(err));
    }
    await options.migrator.query('UPDATE platform_mail_log SET result = $3, at = now() WHERE account_id = $1 AND notification_id = $2', [n.account_id, n.id, result]);
  }
}

async function consume(options: WorkerOptions, events: readonly OutboxEvent[], startedAt: Date): Promise<void> {
  const fresh = events.filter((e) => e.createdAt >= startedAt);
  const business = fresh.filter((e): e is BusinessEvent => e.kind === 'business');
  for (const e of business) {
    if (!relevant(e)) continue;
    const event: EventRow = { event_id: e.eventId, account_id: e.accountId, sub_account_id: e.subAccountId, event_type: e.type, record_kind: e.recordKind, record_id: e.recordId, data: e.data, activity_id: e.activityId, created_at: e.createdAt };
    const calls: OutgoingCall[] = [];
    const mail = await inTransaction(options.migrator, (client) => apply(client, event, options, calls));
    for (const call of calls) {
      try {
        await options.fetch?.(call.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'webhook-id': call.eventId, 'webhook-timestamp': String(Math.floor((options.now ?? Date.now)() / 1000)) },
          body: call.body,
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        options.onError?.(err);
      }
    }
    for (const email of mail) {
      try {
        await options.sendEmail(email);
      } catch (err) {
        options.onError?.(err);
      }
    }
  }
  const edits = fresh.filter((e): e is ChangeNotice & { subAccountId: string; activityId: string } => e.kind === 'change' && !e.tombstone && e.subAccountId !== null && e.activityId !== null);
  if (edits.length > 0) {
    const { rows } = await options.migrator.query<{ sub_account_id: string; record_id: string }>(
      `SELECT DISTINCT f.sub_account_id, f.record_id FROM record_followers f
       JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS c(sub_account_id, account_id, record_id) USING (sub_account_id, account_id, record_id)`,
      [edits.map((e) => e.subAccountId), edits.map((e) => e.accountId), edits.map((e) => e.recordId)],
    );
    const followed = new Set(rows.map((r) => `${r.sub_account_id}:${r.record_id}`));
    for (const e of edits) {
      if (!followed.has(`${e.subAccountId}:${e.recordId}`)) continue;
      const event: ChangeRow = { event_id: e.eventId, account_id: e.accountId, sub_account_id: e.subAccountId, record_kind: e.recordKind, record_id: e.recordId, activity_id: e.activityId };
      await inTransaction(options.migrator, (client) => applyChange(client, event));
    }
  }
  if (options.db) await queueDeliveries(options.migrator, options.db, business, options.now ?? Date.now);
}

export interface Worker {
  stop(): Promise<void>;
  wake(): void;
  settle(): Promise<void>;
}

export function startWorker(options: WorkerOptions): Worker {
  let started: Promise<Date> | null = null;
  const startedAt = (): Promise<Date> =>
    (started ??= databaseNow(options.migrator)
      .then((now) => new Date(now.getTime() - 10 * 60_000))
      .catch((error: unknown) => {
        started = null;
        throw error;
      }));
  const relay = new SnapshotRelay({
    name: CONSUMER,
    connect: async () => {
      const client = new pg.Client(options.migrator.options);
      client.on('error', () => undefined);
      await client.connect();
      return client;
    },
    publish: async (events) => consume(options, events, await startedAt()),
    afterPass: () => mailNotifications(options),
    idleMs: options.pollMs ?? 250,
    retryMs: options.pollMs ?? 250,
    ...(options.onError ? { onError: options.onError } : {}),
  });
  relay.start();
  return {
    stop: () => relay.stop(),
    wake: () => relay.wake(),
    settle: () => relay.settle(),
  };
}
