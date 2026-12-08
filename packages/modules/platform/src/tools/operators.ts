// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { appLink, signClaims, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import { staffRealm } from '../sign-in.ts';
import { inviteOperator } from '../store.ts';
import { INVITATION_LINK, Id, Instant, NOT_COPIED, dbNow, forbidden, hash, invalid, one, platformTool, requestHost, rows } from '../util.ts';

export const OPERATOR_KEY = /^[A-Za-z0-9_-]{32,128}$/;

const SHA256_HEX = /^[0-9a-f]{64}$/;

export async function operatorKeyInvitation(migrator: Pool, context: ToolContext, key: string): Promise<string | null> {
  const brandId = context.tenant.brandId ?? null;
  if (brandId === null || (await requestHost(context)) === null || !(await staffRealm(migrator, context.tenant.accountId))) return null;
  const match = await one<{ id: string }>(
    migrator as unknown as ClientBase,
    `SELECT id FROM platform_objects
      WHERE account_id = $1 AND kind = 'invitation' AND deleted_at IS NULL AND data->>'operator' = 'true'
        AND data->>'status' = 'waiting' AND data->>'brandId' = $2 AND data->>'linkHash' = $3`,
    [context.tenant.accountId, brandId, hash(key)],
  );
  return match?.id ?? null;
}

export interface OperatorsOptions {
  migrator: Pool;
  linkKey?: string | Buffer;
}

interface OperatorInvitation {
  email: string;
  brandId: string;
  expiresAt: string;
}

export function operatorsTools(options: OperatorsOptions): AnyTool[] {
  const invite = platformTool({
    name: 'operators.invite',
    title: 'Invite one of our Operators',
    description:
      "Operators only, in our staff realm: invites someone by email to be one of our Operators, signing in on the staff realm's host with a passkey they register from the link. The link is answered here once (never emailed or kept): pass it on yourself. It works for 7 days. Given keySha256 (the SHA-256, hex, of a secret you made), the link is that bare secret instead, and none is answered. While the staff realm has no Operator, the install's migrate step invites the first one this way.",
    input: z.object({
      email: z.string(),
      keySha256: z.string().max(200).optional(),
    }),
    output: z.object({ id: Id, email: z.string(), expiresAt: Instant, link: z.string().nullable() }),
    shownOnce: ['link'],
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'An Operator invitation stands until it is accepted or ends after 7 days.' },
    scope: 'account',
    permission: { module: 'operations', action: 'create' },
    principals: ['operator'],
    copy: NOT_COPIED,
    examples: [{ email: 'alex@staff.example' }],
    handler: async (input, context) => {
      if (!(await staffRealm(options.migrator, context.tenant.accountId))) throw forbidden('Our Operators are invited in our staff realm only.');
      const email = input.email.trim().toLowerCase();
      if (!z.email().safeParse(email).success) throw invalid('email', `"${input.email}" is not an email address.`);
      if (input.keySha256 !== undefined && !SHA256_HEX.test(input.keySha256)) throw invalid('keySha256', "Give the SHA-256 of the link's secret, as 64 lower-case hex digits.");
      const host = await requestHost(context);
      const linkKey = input.keySha256 === undefined ? options.linkKey : undefined;
      if (input.keySha256 === undefined && (linkKey === undefined || host === null)) throw new ToolError({ code: 'internal', message: 'Invitation links are not set up on this server.' });
      const secret = input.keySha256 === undefined ? randomBytes(32).toString('base64url') : null;
      const made = await inviteOperator<OperatorInvitation>(context, email, input.keySha256 ?? hash(secret ?? ''));
      context.activity.event({ type: 'operators.invited', schemaVersion: 1, subAccountId: null, data: { invitationId: made.id, email } });
      let link: string | null = null;
      if (secret !== null && linkKey !== undefined && host !== null) {
        const token = signClaims(linkKey, { k: INVITATION_LINK, i: made.id, h: host, b: made.data.brandId, s: secret });
        link = appLink(host, `/auth/invitations/open?token=${token}`);
      }
      return { id: made.id, email: made.data.email, expiresAt: made.data.expiresAt, link };
    },
  });

  const list = platformTool({
    name: 'operators.list',
    title: 'List our Operators',
    description: 'Operators only, in our staff realm: who our Operators are (you among them, as me) and the Operator invitations still waiting.',
    input: z.object({}),
    output: z.object({
      me: Id.nullable(),
      operators: z.array(z.object({ id: Id, email: z.string(), name: z.string() })),
      invitations: z.array(z.object({ id: Id, email: z.string(), expiresAt: Instant })),
    }),
    tables: [],
    actionClass: 'read',
    scope: 'account',
    permission: { module: 'operations', action: 'view' },
    principals: ['operator'],
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (_input, context) => {
      const accountId = context.tenant.accountId;
      if (!(await staffRealm(options.migrator, accountId))) throw forbidden('Our Operators are listed in our staff realm only.');
      const migrator = options.migrator as unknown as ClientBase;
      const operators = await rows<{ id: string; email: string; name: string }>(
        migrator,
        'SELECT id, email, name FROM users WHERE account_id = $1 AND deactivated_at IS NULL ORDER BY lower(email), id',
        [accountId],
      );
      const now = await dbNow(context);
      const waiting = await rows<{ id: string; email: string; expires_at: string }>(
        migrator,
        `SELECT id, data->>'email' AS email, data->>'expiresAt' AS expires_at FROM platform_objects
          WHERE account_id = $1 AND kind = 'invitation' AND deleted_at IS NULL AND data->>'operator' = 'true' AND data->>'status' = 'waiting'
          ORDER BY created_at, id`,
        [accountId],
      );
      const invitations = waiting.filter((o) => Date.parse(o.expires_at) > now).map((o) => ({ id: o.id, email: o.email, expiresAt: o.expires_at }));
      const me = context.tenant.principal.id;
      return { me: operators.some((o) => o.id === me) ? me : null, operators, invitations };
    },
  });

  return [invite, list];
}
