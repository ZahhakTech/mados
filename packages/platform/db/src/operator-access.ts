// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

interface Queryable {
  query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface OperatorAccessDecision {
  id: string;
  operatorId: string;
  subAccountIds: readonly string[];
  expiresAt: Date;
  revoked: boolean;
}

export async function putOperatorAccess(db: Queryable, access: OperatorAccessDecision): Promise<void> {
  await db.query('SELECT tenancy.operator_access_put($1::uuid, $2, $3::uuid[], $4::timestamptz, $5)', [
    access.id,
    access.operatorId,
    [...access.subAccountIds],
    access.expiresAt.toISOString(),
    access.revoked,
  ]);
}
