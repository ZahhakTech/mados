// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { restRoute } from '@mados/tools';
import type { Composition } from './compose.ts';
import { ensureInstall } from './install.ts';

export type FirstRunOutcome = 'skipped' | 'closed' | 'done';

interface Answer {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
  code: string | null;
}

async function call(composition: Composition, host: string, tool: string, input: Record<string, unknown>): Promise<Answer> {
  const found = composition.registry.get(tool);
  if (!found) throw new Error(`first run: ${tool} is not composed here`);
  const route = restRoute(found);
  const response = await composition.fetch(
    new Request(`https://${host}${route.path}`, { method: route.method, headers: { 'content-type': 'application/json', 'operation-id': randomUUID() }, body: JSON.stringify(input) }),
  );
  const body = (await response.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: { code?: string } };
  return { ok: response.ok, status: response.status, data: body.data ?? {}, code: body.error?.code ?? null };
}

export async function firstRun(composition: Composition): Promise<FirstRunOutcome> {
  const env = composition.config.env;
  const name = env['MADOS_FIRST_RUN_AGENCY']?.trim();
  if (!name) return 'skipped';
  const ownerEmail = env['MADOS_FIRST_RUN_OWNER_EMAIL']?.trim();
  const password = env['MADOS_FIRST_RUN_OWNER_PASSWORD'];
  const appHost = (env['MADOS_FIRST_RUN_APP_HOST'] ?? composition.config.appHosts[0] ?? '').trim().toLowerCase();
  if (!ownerEmail || !password || !appHost) throw new Error('first run: MADOS_FIRST_RUN_OWNER_EMAIL, MADOS_FIRST_RUN_OWNER_PASSWORD and MADOS_FIRST_RUN_APP_HOST are needed with MADOS_FIRST_RUN_AGENCY');
  const setupToken = env['MADOS_SETUP_TOKEN']?.trim();
  if (!setupToken || composition.config.setupTokenSha256 === null) return 'closed';
  const migrator = composition.pools.migrator;
  const { rows: others } = await migrator.query("SELECT 1 FROM accounts WHERE kind <> 'install' LIMIT 1");
  if (others.length > 0) return 'closed';

  await ensureInstall(composition, appHost);

  const first = await call(composition, appHost, 'accounts.first-run', { name, ownerEmail, setupToken });
  if (!first.ok) {
    if (first.code === 'unknown_tool' || first.code === 'not_found') return 'closed';
    throw new Error(`first run: accounts.first-run answered ${first.status} ${first.code ?? ''}`);
  }
  const link = typeof first.data['invitationLink'] === 'string' ? first.data['invitationLink'] : '';
  if (!URL.canParse(link)) throw new Error('first run: accounts.first-run gave no invitation link');
  const at = new URL(link);
  const token = at.searchParams.get('token');
  if (!token) throw new Error('first run: the invitation link carries no token');
  await composition.wakeHosts();
  const accepted = await call(composition, at.host, 'auth.invitations.accept', { token, password });
  if (!accepted.ok) throw new Error(`first run: accepting the Owner's invitation on the Agency's host answered ${accepted.status} ${accepted.code ?? ''}`);
  return 'done';
}
