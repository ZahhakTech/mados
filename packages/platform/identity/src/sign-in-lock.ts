// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase } from 'pg';

export async function lockSignIn(db: ClientBase, accountId: string, email: string, realm = ''): Promise<void> {
  await db.query({
    name: 'identity.lock_sign_in',
    text: "SELECT pg_advisory_xact_lock(hashtextextended('sign-in:' || $1::text || ':' || $2::text || ':' || $3::text, 0))",
    values: [accountId, realm, email.trim().toLowerCase()],
  });
}
