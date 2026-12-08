// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { addPublicToken, secrets } from '@mados/db';
import { EXAMPLE_ID, Id, actingUser, dbOf, forbidden, invalid, kept, notFound, one, placeOf, recordTool, rows, userInSubAccount, type Place } from '@mados/record-core';
import { ToolError, appLink, notAGuess, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, logChange, principalOf, type ObjectKind, type Row } from '../objects.ts';
import { connectAccounts, signInLink } from './accounts.ts';
import { MARKETING, SocialAccount, accountOut, type Networks } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const INVITE: ObjectKind = {
  kind: 'social-account-invite',
  table: 'social_account_invites',
  columns: ['email', 'status', 'expires_at', 'requested_by', 'requested_by_user', 'requester_name', 'email_status', 'email_detail'],
  remove: { status: 'revoked' },
};

export const INVITE_TOKEN = 'marketing.social-invite';
const INVITE_SECRET = 'marketing.social-invite-link';
const SEND = 'email.send';
const INVITE_DAYS = 7;
const EXPIRED_GRACE_DAYS = 30;
const DAY = 86_400_000;

const Instant = BoundedOffsetInstant;
const Token = z.string().min(22).max(512);
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'An invite lets one client connect accounts to one Sub-account.' } as const;

const Invite = z.object({
  id: Id,
  email: z.string(),
  status: z.enum(['active', 'revoked']),
  expired: z.boolean(),
  expiresAt: Instant,
  requestedBy: z.string(),
  requesterName: z.string(),
  emailStatus: z.string().nullable(),
  emailDetail: z.string().nullable(),
  accountIds: z.array(Id),
  createdAt: Instant,
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function inviteOut(db: ClientBase, place: Place, row: Row, now: number): Promise<z.input<typeof Invite>> {
  const accounts = await rows<{ id: string }>(db, 'SELECT id FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND invite_id = $3 ORDER BY connected_at, id', [place.subAccountId, place.accountId, row.id]);
  const expiresAt = isoOrNull(row['expires_at']) ?? new Date(0).toISOString();
  return {
    id: row.id,
    email: String(row['email']),
    status: row['status'] === 'revoked' ? 'revoked' : 'active',
    expired: Date.parse(expiresAt) <= now,
    expiresAt,
    requestedBy: String(row['requested_by']),
    requesterName: String(row['requester_name']),
    emailStatus: (row['email_status'] as string | null) ?? null,
    emailDetail: (row['email_detail'] as string | null) ?? null,
    accountIds: accounts.map((a) => a.id),
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
  };
}

async function inviteUrl(context: ToolContext, token: string): Promise<string> {
  const theme = await context.tools.call('brands.theme.get', {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  return appLink(typeof host === 'string' && host !== '' ? host : 'connect.invalid', `/social-invite/${token}`);
}

async function inviteByToken(db: ClientBase, place: Place, token: string, now: number, lock = false): Promise<Row> {
  const row = await one<Row>(db, `SELECT * FROM social_account_invites WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    sha256(token),
  ]);
  if (!row || row['status'] !== 'active') throw notFound();
  const end = (row['expires_at'] as Date).getTime();
  if (end <= now) throw forbidden(`This invite expired on ${new Date(end).toISOString().slice(0, 10)}. Ask whoever sent it for a new one.`);
  return row;
}

export function inviteTools(networks: Networks): AnyTool[] {
  const create = recordTool({
    name: 'social-accounts.invites.create',
    title: 'Invite a client to connect its social accounts',
    description:
      "Emails the client (by their email) a secure link to connect its own social accounts to this Sub-account through each network's sign-in, with no sign-in to the app and no password shared. The link works for 7 days, only to connect accounts, and names you; each account connected through it appears here and you get a Notification. The answer's url is the link; asking again for the same email while its invite works answers the same invite and sends nothing. Under a Send limit, an agent's invite to an address outside it waits for a person.",
    input: z.object({ email: z.email().max(320), message: z.string().max(2_000).optional().describe('A note to the client, added to the email.') }),
    output: z.object({ invite: Invite, url: z.string() }),
    tables: ['social_account_invites'],
    actionClass: 'irreversible',
    undo: { none: 'The email went; revoke the invite with social-accounts.invites.revoke.' },
    permission: { module: MARKETING, action: 'manage-settings' },
    includes: [SEND, 'brands.theme.get'],
    copy: COPY,
    examples: [{ email: 'owner@acme.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const email = input.email.trim().toLowerCase();
      const live = await one<Row>(
        db,
        `SELECT * FROM social_account_invites WHERE sub_account_id = $1 AND account_id = $2 AND lower(email) = $3 AND status = 'active' AND expires_at > $4
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [place.subAccountId, place.accountId, email, new Date(now).toISOString()],
      );
      if (live) {
        const token = await secrets.get(db, String(live['link_secret_id']), INVITE_SECRET);
        if (token !== null) return kept(context, { invite: await inviteOut(db, place, live, now), url: await inviteUrl(context, token) });
      }
      const userId = actingUser(context.tenant);
      const requester = userId === null ? '' : (await userInSubAccount(db, place, userId)).name;
      const token = await addPublicToken(db, { kind: INVITE_TOKEN, expiresAt: new Date(now + (INVITE_DAYS + EXPIRED_GRACE_DAYS) * DAY) });
      const url = await inviteUrl(context, token);
      const who = requester === '' ? 'We' : requester;
      const sent = await context.tools.call(SEND, {
        to: email,
        subject: `${who === 'We' ? 'Connect' : `${who} asks you to connect`} your social accounts`,
        text: [
          `${who} ${who === 'We' ? 'ask' : 'asks'} you to connect your social accounts, so posts can be published for you. You sign in to each network yourself; no password is shared.`,
          ...(input.message === undefined || input.message.trim() === '' ? [] : ['', input.message.trim()]),
          '',
          `Connect your accounts: ${url}`,
          '',
          `The link works for ${INVITE_DAYS} days.`,
        ].join('\n'),
        purpose: 'informational:social-invite',
        system: { action: { label: 'Connect your accounts', url } },
      });
      if (!sent.ok && (sent.error.code === 'approval_required' || sent.error.code === 'forbidden')) throw new ToolError(sent.error);
      const record = sent.ok ? (sent.data as { status?: unknown; statusDetail?: unknown }) : null;
      const secretId = await secrets.put(db, { purpose: INVITE_SECRET, value: token });
      const row = await insertRow(db, place, INVITE, {
        id: uuidv7(),
        email,
        link_sha256: sha256(token),
        link_secret_id: secretId,
        status: 'active',
        expires_at: new Date(now + INVITE_DAYS * DAY).toISOString(),
        requested_by: principalOf(context),
        requested_by_user: userId,
        requester_name: requester,
        email_status: record ? String(record.status) : 'not-sent',
        email_detail: record ? ((typeof record.statusDetail === 'string' ? record.statusDetail : null) ?? null) : sent.ok ? null : sent.error.message,
      });
      logChange(context, INVITE, null, row);
      context.activity.event({ type: 'marketing.social-invite.sent', schemaVersion: 1, data: { inviteId: row.id } });
      return { invite: await inviteOut(db, place, row, now), url };
    },
  });

  const revoke = recordTool({
    name: 'social-accounts.invites.revoke',
    title: 'Revoke an invite to connect social accounts',
    description: 'Revokes an invite: its link stops working at once, and a restore from backup never makes it work again. Accounts already connected through it stay. Undo makes it work again until its end.',
    input: z.object({ id: Id }),
    output: Invite,
    tables: ['social_account_invites'],
    actionClass: 'reversible',
    endsAccess: { journaled: 'marketing.social-invite.revoked' },
    permission: { module: MARKETING, action: 'manage-settings' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await one<Row>(db, 'SELECT * FROM social_account_invites WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, input.id]);
      if (!before) throw notFound();
      const { row, changed } = await changeRow(context, db, place, INVITE, before, { status: 'revoked' });
      if (changed) context.activity.event({ type: 'marketing.social-invite.revoked', schemaVersion: 1, data: { inviteId: row.id } });
      const out = await inviteOut(db, place, row, context.now());
      return changed ? out : kept(context, out);
    },
  });

  const list = recordTool({
    name: 'social-accounts.invites.list',
    title: 'List invites to connect social accounts',
    description: "The Sub-account's invites, newest first: each one's email, who asked, whether it still works, what its email became and the accounts connected through it.",
    input: z.object({}),
    output: z.object({ invites: z.array(Invite) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(db, 'SELECT * FROM social_account_invites WHERE sub_account_id = $1 AND account_id = $2 ORDER BY created_at DESC, id LIMIT 200', [place.subAccountId, place.accountId]);
      const out = [];
      for (const row of found) out.push(await inviteOut(db, place, row, context.now()));
      return { invites: out };
    },
  });

  const NetworkChoice = z.object({ name: z.string(), label: z.string(), kind: z.string(), signInUrl: z.string() });
  const open = recordTool({
    name: 'social-accounts.invites.open',
    title: 'Open an invite to connect social accounts',
    description: "What a client's invite link opens, with no sign-in: who asked, the networks they can connect through each one's own sign-in, those coming soon (not available yet), the accounts already connected through it, and until when it works. An expired or revoked invite is refused.",
    input: z.object({ invite: Token }),
    output: z.object({
      requesterName: z.string(),
      email: z.string(),
      expiresAt: Instant,
      networks: z.array(NetworkChoice),
      comingSoon: z.array(z.object({ name: z.string(), label: z.string(), kind: z.string() })),
      accounts: z.array(SocialAccount),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: INVITE_TOKEN, value: input.invite }) },
    copy: COPY,
    examples: [{ invite: 'si-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const invite = await inviteByToken(db, place, input.invite, context.now());
      const accounts = await rows<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND invite_id = $3 ORDER BY connected_at, id', [place.subAccountId, place.accountId, invite.id]);
      return {
        requesterName: String(invite['requester_name']),
        email: String(invite['email']),
        expiresAt: isoOrNull(invite['expires_at']) ?? new Date(0).toISOString(),
        networks: await Promise.all(networks.all.map(async (n) => ({ name: n.name, label: n.label, kind: n.kind, signInUrl: await signInLink(db, place, n) }))),
        comingSoon: networks.comingSoon.map((n) => ({ name: n.name, label: n.label, kind: n.kind })),
        accounts: accounts.map((a) => accountOut(networks, a)),
      };
    },
  });

  const connect = recordTool({
    name: 'social-accounts.invites.connect',
    title: 'Connect social accounts through an invite',
    description:
      "What the client's sign-in through an invite does: without code it answers the network's sign-in link; with the code the sign-in handed back it connects the accounts the client chose (which must grant posting) to the invite's Sub-account, naming the invite, and the requester gets a Notification. Only while the invite works.",
    input: z.object({
      invite: Token,
      network: z.string().min(1).max(63),
      code: notAGuess(z.string().min(1).max(4_000)).optional(),
      state: z.string().min(1).max(2_000).optional().describe("The state the network's sign-in handed back with the code, for a network whose link carries one."),
    }),
    output: z.object({ accounts: z.array(SocialAccount), signInUrl: z.string().nullable() }),
    tables: ['social_accounts', 'campaign_targets'],
    actionClass: 'compensatable',
    undo: { none: 'An Admin disconnects an account with social-accounts.disconnect.' },
    permission: { module: MARKETING, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: INVITE_TOKEN, value: input.invite }) },
    copy: COPY,
    examples: [{ invite: 'si-0123456789abcdefghijklmnop', network: 'fake-social', code: 'social-code' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const invite = await inviteByToken(db, place, input.invite, context.now(), true);
      const closed = networks.unavailable(input.network);
      if (closed !== null) throw invalid('network', closed);
      const network = networks.get(input.network);
      if (!network) throw notFound();
      if (input.code === undefined) return kept(context, { accounts: [], signInUrl: await signInLink(db, place, network) });
      const accounts = await connectAccounts(context, place, networks, network.name, input.code, undefined, invite.id, input.state);
      const requester = (invite['requested_by_user'] as string | null) ?? null;
      context.activity.event({
        type: 'marketing.social-invite.used',
        schemaVersion: 1,
        data: {
          inviteId: invite.id,
          accountIds: accounts.map((a) => a.id),
          ...(requester === null
            ? {}
            : { notify: { userIds: [requester], kind: 'record.changed', title: `${String(invite['email'])} connected ${accounts.map((a) => a.name).join(', ')}`, body: `Connected through your invite on ${network.label}.`, recordId: accounts[0]?.id ?? null } }),
        },
      });
      return { accounts, signInUrl: null };
    },
  });

  return [create, revoke, list, open, connect];
}
