// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createAppClientSync, type AppClientRegistration, type AppClientService } from '@mados/identity';
import type { Pool } from 'pg';

export interface AppClientsWorker {
  settle(): Promise<void>;

  stop(): Promise<void>;
}

export interface AppClientsOptions {
  migrator: Pool;
  service: AppClientService;
  pollMs?: number;
  onError?: (error: unknown) => void;
}

const WANTED = `
  SELECT d.account_id, (d.data->>'brandId')::uuid AS brand_id, d.data->>'clientId' AS client_id, d.data->>'name' AS name,
         d.data->>'clientSecretHash' AS secret_hash, d.data->'redirectUris' AS redirect_uris
    FROM platform_objects d
   WHERE d.kind = 'developer-app' AND d.deleted_at IS NULL AND jsonb_typeof(d.data->'brandId') = 'string'
  UNION
  SELECT a.account_id, s.brand_id, d.data->>'clientId' AS client_id, d.data->>'name' AS name,
         d.data->>'clientSecretHash' AS secret_hash, d.data->'redirectUris' AS redirect_uris
    FROM platform_objects a
    JOIN platform_objects d ON d.kind = 'developer-app' AND d.deleted_at IS NULL AND d.id::text = a.data->>'developerAppId'
     AND d.account_id = CASE WHEN a.data->>'kind' = 'marketplace' AND jsonb_typeof(a.data->'developerAccountId') = 'string'
                             THEN (a.data->>'developerAccountId')::uuid ELSE a.account_id END
    JOIN sub_accounts s ON s.account_id = a.account_id AND s.deleted_at IS NULL
     AND (jsonb_typeof(a.data->'subAccountIds') IS DISTINCT FROM 'array' OR a.data->'subAccountIds' ? s.id::text)
   WHERE a.kind = 'app' AND a.deleted_at IS NULL AND a.data->>'status' IS DISTINCT FROM 'uninstalled'`;

export function startAppClients(options: AppClientsOptions): AppClientsWorker {
  const { migrator } = options;
  const sync = createAppClientSync(migrator, options.service);
  const pollMs = options.pollMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;

  async function pass(): Promise<void> {
    const { rows } = await migrator.query<{ account_id: string; brand_id: string; client_id: string | null; name: string | null; secret_hash: string | null; redirect_uris: unknown }>(WANTED);
    const wanted: AppClientRegistration[] = rows.flatMap((r) =>
      r.client_id === null || r.secret_hash === null
        ? []
        : [
            {
              accountId: r.account_id,
              brandId: r.brand_id,
              clientId: r.client_id,
              name: r.name ?? r.client_id,
              secretHash: r.secret_hash,
              redirectUris: Array.isArray(r.redirect_uris) ? r.redirect_uris.filter((u): u is string => typeof u === 'string') : [],
            },
          ],
    );
    await sync.sync(wanted);
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await pass();
    } catch (error) {
      options.onError?.(error);
    }
    if (!stopped) timer = setTimeout(() => void run(), pollMs);
  }

  function run(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    running ??= tick().finally(() => {
      running = null;
    });
    return running;
  }

  timer = setTimeout(() => void run(), pollMs);
  return {
    async settle() {
      if (stopped) return;
      if (running) await running;
      await run();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (running) await running.catch(() => undefined);
    },
  };
}
