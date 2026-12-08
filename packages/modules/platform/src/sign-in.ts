// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { UNASSIGNED_STAFF_BRAND } from '@mados/identity';
import { defineAttemptLimit } from '@mados/tools';
import type { Pool, PoolClient } from 'pg';

export interface SignInUser {
  id: string;
  email: string;
  subAccountIds: string[];
  permissionVersion: number;
}

export async function signInUser(client: Pool | PoolClient, at: { accountId: string; brandId: string }, who: { email: string } | { emailHash: string } | { userId: string }): Promise<SignInUser | null> {
  const by = 'email' in who ? 'email' : 'emailHash' in who ? 'hash' : 'id';
  const { rows } = await client.query<{ id: string; email: string; permission_version: string; sub_account_ids: string[] }>(
    `SELECT u.id, u.email, u.permission_version,
            coalesce(array_agg(s.id ORDER BY lower(s.name), s.id) FILTER (WHERE s.id IS NOT NULL), '{}') AS sub_account_ids
       FROM users u
       LEFT JOIN sub_accounts s ON s.account_id = u.account_id AND s.brand_id = $2 AND s.deleted_at IS NULL
        AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = s.id))
      WHERE u.account_id = $1 AND u.deactivated_at IS NULL
        AND ${by === 'email' ? 'lower(u.email) = $3' : by === 'hash' ? "encode(sha256(convert_to(u.email, 'UTF8')), 'hex') = $3" : 'u.id::text = $3'}
      GROUP BY u.account_id, u.id, u.email, u.reach, u.permission_version
     HAVING u.reach = 'all' OR count(s.id) > 0 OR $2::uuid IN (${UNASSIGNED_STAFF_BRAND})`,
    [at.accountId, at.brandId, 'email' in who ? who.email.trim().toLowerCase() : 'emailHash' in who ? who.emailHash : who.userId],
  );
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, email: row.email, subAccountIds: row.sub_account_ids, permissionVersion: Number(row.permission_version) };
}

export async function offersWholeAccount(client: Pool | PoolClient, accountId: string, userId: string): Promise<boolean> {
  const { rows } = await client.query<{ whole: boolean }>(
    `SELECT (u.reach = 'all' AND EXISTS (SELECT 1 FROM account_user_roles ar WHERE ar.account_id = u.account_id AND ar.user_id = u.id)) AS whole
       FROM users u WHERE u.account_id = $1 AND u.id = $2 AND u.deactivated_at IS NULL`,
    [accountId, userId],
  );
  return rows[0]?.whole === true;
}

export async function staffRealm(client: Pool | PoolClient, accountId: string): Promise<boolean> {
  const { rows } = await client.query<{ staff: boolean | null }>('SELECT tenancy.install_account_id() = $1::uuid AS staff', [accountId]);
  return rows[0]?.staff === true;
}

export type SignInNeeds ='nothing' | 'second-factor' | 'set-up-second-factor' | 'identity-provider';

export async function signInNeeds(client: Pool | PoolClient, at: { accountId: string; brandId: string }, user: SignInUser): Promise<SignInNeeds> {
  const domain = user.email.split('@').pop() ?? '';
  const { rows } = await client.query<{ sso: boolean; factor: boolean; required: boolean }>(
    `SELECT
       EXISTS (SELECT 1 FROM platform_objects o WHERE o.account_id = $1 AND o.kind = 'sign-in' AND o.deleted_at IS NULL AND o.data->>'what' = 'sso'
                 AND o.data->>'brandId' = $2::text AND o.data->>'enforced' = 'true' AND o.data->'emailDomains' ? $4) AS sso,
       EXISTS (SELECT 1 FROM platform_objects o WHERE o.account_id = $1 AND o.kind = 'sign-in' AND o.deleted_at IS NULL AND o.user_id = $3 AND o.data->>'what' = 'factor') AS factor,
       EXISTS (SELECT 1 FROM platform_objects o WHERE o.account_id = $1 AND o.kind = 'sign-in' AND o.deleted_at IS NULL AND o.user_id IS NULL
                 AND o.data->>'what' = 'mfa-required' AND o.data->>'required' = 'true') AS required`,
    [at.accountId, at.brandId, user.id, domain],
  );
  const row = rows[0];
  if (row?.sso) return 'identity-provider';
  if (row?.factor) return 'second-factor';
  if (row?.required) return 'set-up-second-factor';
  return 'nothing';
}

export const emailAttemptKey = (host: string, email: string): string => `${host} ${email.trim().toLowerCase()}`;

const PAUSED = 'Too many attempts: sign-in is paused for a while. Try again later, or reset your password.';
const QUIET = 'Nothing is sent past this limit, and the answer is the same.';

export const EMAIL_UNCONFIRMED_KIND = 'sign-in';
export const EMAIL_UNCONFIRMED = 'email-unconfirmed';
export const EMAIL_CONFIRM_REQUESTED = 'auth.email-confirm.requested';
export const EMAIL_CONFIRM_LINK = 'email-confirm';

export const PASSWORD_UNCHOSEN = 'password-unchosen';

export function emailUnconfirmed(client: Pool | PoolClient, accountId: string, userId: string): Promise<boolean> {
  return signInMarked(client, accountId, userId, EMAIL_UNCONFIRMED);
}

export async function signInMarked(client: Pool | PoolClient, accountId: string, userId: string, what: string): Promise<boolean> {
  const { rows } = await client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM platform_objects WHERE account_id = $1 AND kind = $2 AND user_id IS NULL AND deleted_at IS NULL AND data->>'what' = $4 AND data->>'userId' = $3::text",
    [accountId, EMAIL_UNCONFIRMED_KIND, userId, what],
  );
  return (rows[0]?.n ?? 0) > 0;
}

export const EMAIL_CONFIRM_AGAIN = defineAttemptLimit({
  name: 'auth.email-confirm.again',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'We sent several confirmation emails already. Try again in an hour.',
});

export const SIGN_IN_EMAIL = defineAttemptLimit({
  name: 'auth.sign-in.email',
  per: 'account',
  rule: { slowAfter: 5, pauseAfter: 10, pauseMs: 15 * 60_000, quietMs: 24 * 3_600_000 },
  past: 'refuse',
  onPass: 'reset',
  message: PAUSED,
});
export const SIGN_IN_ADDRESS = defineAttemptLimit({
  name: 'auth.sign-in.address',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 50, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'give-back',
  message: PAUSED,
});
export const PASSKEY_CHALLENGE_ADDRESS = defineAttemptLimit({
  name: 'auth.passkey.challenge-address',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 60, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many passkey attempts from here: try again in a while, or use your password.',
});
export const MFA_PROOF = defineAttemptLimit({
  name: 'auth.mfa.proof',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 15 * 60_000, quietMs: 15 * 60_000 },
  past: 'refuse',
  onPass: 'reset',
  message: 'Too many wrong codes: try again in a few minutes.',
});
export const RESET_EMAIL = defineAttemptLimit({
  name: 'auth.password-reset.email',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 3, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'quiet',
  onPass: 'none',
  message: QUIET,
});
export const RESET_ADDRESS = defineAttemptLimit({
  name: 'auth.password-reset.address',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 30, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'quiet',
  onPass: 'none',
  message: QUIET,
});
