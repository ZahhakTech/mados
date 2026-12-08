// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import { handleOf } from '@mados/relay';
import type { TenantContext } from '@mados/tools';
import type { Pool } from 'pg';
import type { Row } from './objects.ts';
import { accountKey } from './tools/channels.ts';

type PageChannel = 'facebook' | 'instagram';

export interface PageFieldsOptions {
  migrator: Pool;
  db: Pick<TenantDatabase, 'withTenantClient'>;
  fields: readonly string[];
  subscribe(request: { channel: PageChannel; account: string; key: string }): Promise<{ fields: readonly string[]; refused: string | null }>;
  revoked?(request: { channel: PageChannel; account: string; reason: string; at: number }): Promise<boolean>;
  now: () => number;
  firstAfterMs?: number;
  everyMs?: number;
  onError?: (error: unknown) => void;
}

export interface PageFields {
  stop(): Promise<void>;
  settle(): Promise<void>;
}

const SYSTEM: TenantContext['principal'] = { kind: 'system', id: 'conversations.page-fields' };
const LABEL: Readonly<Record<PageChannel, string>> = { facebook: 'Messenger', instagram: 'Instagram' };
const LIVE = "a.channel IN ('facebook', 'instagram') AND a.deleted_at IS NULL AND a.status NOT IN ('disconnected', 'revoked') AND a.key_secret_id IS NOT NULL";
const PLACE_LIVE = `tenancy.sub_account_live(a.account_id, a.sub_account_id)
  AND EXISTS (SELECT 1 FROM sub_accounts s WHERE s.account_id = a.account_id AND s.id = a.sub_account_id AND s.paused_at IS NULL)
  AND EXISTS (SELECT 1 FROM accounts c WHERE c.id = a.account_id AND c.closed_at IS NULL AND c.purged_at IS NULL)`;

const recorded = (fields: readonly string[]): string[] => [...new Set(fields)].sort();
const same = (a: readonly string[] | null, b: readonly string[]): boolean => a !== null && a.length === b.length && a.every((field, i) => field === b[i]);

interface Found {
  account_id: string;
  sub_account_id: string;
  id: string;
  channel: PageChannel;
  webhook_fields: string[] | null;
  external_id: string;
}

async function renew(options: PageFieldsOptions, found: Found, fields: readonly string[]): Promise<void> {
  const ctx: TenantContext = { accountId: found.account_id, subAccountId: found.sub_account_id, principal: SYSTEM, permissionVersion: 1 };
  const still = await options.migrator.query(`SELECT 1 FROM channel_accounts a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 AND ${LIVE} AND ${PLACE_LIVE}`, [found.sub_account_id, found.account_id, found.id]);
  if (still.rows.length === 0) return;
  const opened = await options.db.withTenantClient(ctx, async (client) => {
    const { rows } = await client.query<Row>(`SELECT a.* FROM channel_accounts a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 AND ${LIVE}`, [found.sub_account_id, found.account_id, found.id]);
    const row = rows[0];
    const account = row?.['external_id'];
    if (row === undefined || typeof account !== 'string' || account === '') return null;
    const key = await accountKey(client, row);
    return key === null ? null : { key, keyId: row['key_secret_id'] as string, account };
  });
  if (opened === null || handleOf(opened.key) !== null) return;
  const took = await options.subscribe({ channel: found.channel, account: opened.account, key: opened.key });
  const kept = recorded(took.fields);
  if (same(found.webhook_fields, kept)) return;
  await options.db.withTenantClient(ctx, (client) =>
    client.query('UPDATE channel_accounts SET webhook_fields = $4::text[] WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND key_secret_id = $5', [found.sub_account_id, found.account_id, found.id, kept, opened.keyId]),
  );
  if (took.refused !== null) {
    const missing = fields.filter((field) => !kept.includes(field));
    options.onError?.(new Error(`${LABEL[found.channel]} account ${found.id} in Sub-account ${found.sub_account_id}: its Page took no ${missing.join(', ')} (${took.refused}); asked again at the next pass.`));
  }
}

async function pass(options: PageFieldsOptions, stopped: () => boolean): Promise<void> {
  const fields = recorded(options.fields);
  const { rows } = await options.migrator.query<Found>(
    `SELECT a.account_id, a.sub_account_id, a.id, a.channel, a.webhook_fields, a.external_id FROM channel_accounts a
      WHERE ${LIVE} AND ${PLACE_LIVE}
      ORDER BY a.created_at, a.id`,
  );
  for (const found of rows) {
    if (stopped()) return;
    await renew(options, found, fields).catch(async (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      const { kind, code } = error instanceof Error ? (error as { kind?: unknown; code?: unknown }) : {};
      if ((kind === 'revoked' || (kind === 'gone' && code === '100')) && options.revoked) {
        const told = await options.revoked({ channel: found.channel, account: found.external_id, reason, at: options.now() }).catch((failed: unknown) => {
          options.onError?.(failed);
          return false;
        });
        if (told) return;
      }
      options.onError?.(new Error(`${LABEL[found.channel]} account ${found.id} in Sub-account ${found.sub_account_id}: its Page was not subscribed to our webhooks again; asked again at the next pass: ${reason}`));
    });
  }
}

export function startPageFields(options: PageFieldsOptions): PageFields {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  const run = (): Promise<void> =>
    pass(options, () => stopped).catch((error: unknown) => {
      if (!stopped) options.onError?.(error);
    });
  const tick = (): void => {
    if (stopped) return;
    if (running) {
      timer = setTimeout(tick, 60_000);
      return;
    }
    running = run().finally(() => {
      running = null;
      if (!stopped) timer = setTimeout(tick, options.everyMs ?? 24 * 3_600_000);
    });
  };
  timer = setTimeout(tick, options.firstAfterMs ?? 60_000);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
    async settle() {
      while (running) await running;
      running = run();
      await running;
      running = null;
    },
  };
}
