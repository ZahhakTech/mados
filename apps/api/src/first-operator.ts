// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Composition } from './compose.ts';
import { ensureInstall } from './install.ts';

export type FirstOperatorOutcome = 'skipped' | 'closed' | 'invited';

export const FIRST_OPERATOR_PRINCIPAL = 'install-first-operator';

export async function firstOperator(composition: Composition): Promise<{ outcome: FirstOperatorOutcome; host?: string }> {
  const env = composition.config.env;
  const email = env['MADOS_FIRST_OPERATOR_EMAIL']?.trim().toLowerCase();
  if (!email) return { outcome: 'skipped' };
  const keySha256 = env['MADOS_FIRST_OPERATOR_KEY_SHA256']?.trim().toLowerCase() ?? '';
  if (!/^[0-9a-f]{64}$/.test(keySha256)) {
    throw new Error('first operator: MADOS_FIRST_OPERATOR_KEY_SHA256 must be the SHA-256 (64 hex digits) of a key you made, given with MADOS_FIRST_OPERATOR_EMAIL');
  }
  const host = (composition.config.appHosts[0] ?? '').trim().toLowerCase();
  if (!host) throw new Error("first operator: MADOS_APP_HOSTS names no host for the install's own Account");
  const migrator = composition.pools.migrator;
  const { rows: staff } = await migrator.query("SELECT 1 FROM users u JOIN accounts a ON a.id = u.account_id WHERE a.kind = 'install' AND u.deactivated_at IS NULL LIMIT 1");
  if (staff.length > 0) return { outcome: 'closed', host };

  const install = await ensureInstall(composition, host);
  const result = await composition.runtime.run(
    'operators.invite',
    { email, keySha256 },
    {
      tenant: {
        accountId: install.accountId,
        subAccountId: null,
        brandId: install.brandId,
        principal: { kind: 'operator', id: FIRST_OPERATOR_PRINCIPAL },
        permissionVersion: 1,
      },
      surface: 'rest',
      operationId: randomUUID(),
    },
  );
  if (!result.ok) {
    if (result.error.code === 'forbidden') return { outcome: 'closed', host };
    throw new Error(`first operator: operators.invite answered ${result.error.code}: ${result.error.message}`);
  }
  return { outcome: 'invited', host };
}
