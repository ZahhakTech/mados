// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isUuid } from '@mados/shared';

interface Queryable {
  query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export class SubAccountMoveError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SubAccountMoveError';
  }
}

const REFUSALS = new Set(['42501', '22023', '23503']);

async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && REFUSALS.has(code)) throw new SubAccountMoveError((err as Error).message, { cause: err });
    throw err;
  }
}

export async function offerSubAccountMove(db: Queryable, move: { subAccountId: string; toAccountId: string }): Promise<void> {
  if (!isUuid(move.subAccountId) || !isUuid(move.toAccountId)) throw new SubAccountMoveError('A move names a Sub-account and an Account by id.');
  await refusing(() => db.query('SELECT tenancy.move_offer($1::uuid, $2::uuid)', [move.subAccountId, move.toAccountId]));
}

export async function withdrawSubAccountMove(db: Queryable, move: { subAccountId: string }): Promise<boolean> {
  if (!isUuid(move.subAccountId)) return false;
  const { rows } = await refusing(() => db.query<{ found: boolean }>('SELECT tenancy.move_withdraw($1::uuid) AS found', [move.subAccountId]));
  return rows[0]?.found === true;
}

export async function moveSubAccount(
  db: Queryable,
  move: { subAccountId: string; brandId?: string; action: string; entryId: string },
): Promise<{ fromAccountId: string }> {
  if (!isUuid(move.subAccountId) || !isUuid(move.entryId) || (move.brandId !== undefined && !isUuid(move.brandId))) {
    throw new SubAccountMoveError('A move names its Sub-account, Brand and entry by id.');
  }
  const { rows } = await refusing(() =>
    db.query<{ from: string }>('SELECT tenancy.move_accept($1::uuid, $2::uuid, $3, $4::uuid)::text AS "from"', [
      move.subAccountId,
      move.brandId ?? null,
      move.action,
      move.entryId,
    ]),
  );
  const from = rows[0]?.from;
  if (!from) throw new Error('the move answered no Account');
  return { fromAccountId: from };
}
