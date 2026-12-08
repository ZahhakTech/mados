// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { EdgeProvider } from '@mados/edge';
import { provisionBrandHost, retireBrandHost, type SignInHosts } from '@mados/identity';
import { neutralPortalHost } from '@mados/shared';
import type { Pool } from 'pg';

export interface HostsWorker {
  wake(): Promise<void>;

  pending(host: string): Promise<boolean>;

  stop(): Promise<void>;
}

function clientsFor(host: string, kind: 'app' | 'portal'): { surface: 'web' | 'cli' | 'portal'; clientId: string; audience: string }[] {
  if (kind === 'portal') return [{ surface: 'portal', clientId: `${host}-portal`, audience: `${host}-members` }];
  return [
    { surface: 'web', clientId: `${host}-web`, audience: `${host}-staff` },
    { surface: 'cli', clientId: `${host}-cli`, audience: `${host}-staff` },
  ];
}

interface HostRow {
  account_id: string;
  brand_id: string;
  host: string;
}

export interface PortalDomain {
  accountId: string;
  brandId: string;
  host: string;
  subAccountId: string;
}

function withNeutralPortals<K extends string>(rows: readonly (HostRow & { kind: K; neutral: boolean })[]): (HostRow & { kind: K | 'portal' })[] {
  return rows.flatMap(({ neutral, ...row }) => (neutral ? [row, { ...row, host: neutralPortalHost(row.host), kind: 'portal' as const }] : [row]));
}

const HOST_STEP_MS = 30_000;

export function createHostsWorker(options: {
  migrator: Pool;
  signInHosts?: SignInHosts;
  edge?: EdgeProvider;
  portalDomains?: () => Promise<readonly PortalDomain[]>;
  pollMs?: number;
  onError?: (error: unknown) => void;
}): HostsWorker {
  const { migrator } = options;
  const pollMs = options.pollMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;

  const busy = new Set<string>();
  const each = async (name: string, work: () => Promise<void>): Promise<void> => {
    if (busy.has(name)) return;
    busy.add(name);
    const doing = work().finally(() => busy.delete(name));
    doing.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`a Brand host's step took over ${HOST_STEP_MS / 1000} seconds; the pass went on without it`)), HOST_STEP_MS);
      timer.unref();
    });
    try {
      await Promise.race([doing, late]);
    } catch (error) {
      options.onError?.(error);
    } finally {
      clearTimeout(timer);
    }
  };

  async function pass(): Promise<void> {
    const found = await migrator.query<HostRow & { kind: 'app' | 'portal'; neutral: boolean }>(
      `SELECT s.account_id, s.brand_id, s.neutral_host AS host, 'app' AS kind, true AS neutral FROM brand_settings s WHERE s.deleted_at IS NULL
       UNION ALL
       SELECT d.account_id, d.brand_id, d.host, CASE WHEN d.purpose = 'portal' THEN 'portal' ELSE 'app' END, false FROM brand_serving_domains d
        WHERE d.removed_at IS NULL AND d.status = 'verified' AND d.purpose IN ('app', 'portal')
          AND NOT EXISTS (SELECT 1 FROM brand_settings s WHERE s.account_id = d.account_id AND s.brand_id = d.brand_id AND s.deleted_at IS NOT NULL)`,
    );
    const portals = (await options.portalDomains?.()) ?? [];
    const wanted: { rows: (HostRow & { kind: 'app' | 'portal'; subAccountId?: string })[] } = {
      rows: [...withNeutralPortals(found.rows), ...portals.map((p) => ({ account_id: p.accountId, brand_id: p.brandId, host: p.host, kind: 'portal' as const, subAccountId: p.subAccountId }))],
    };
    const done = await migrator.query<HostRow>('SELECT account_id, brand_id, host FROM brand_hosts');
    const key = (r: HostRow) => `${r.account_id} ${r.brand_id} ${r.host}`;
    const wantedKeys = new Set(wanted.rows.map(key));
    const doneKeys = new Set(done.rows.map(key));
    for (const h of done.rows) {
      if (wantedKeys.has(key(h))) continue;
      await each(`retire ${key(h)}`, async () => {
        await retireBrandHost(migrator, { accountId: h.account_id, brandId: h.brand_id, host: h.host });
        await options.signInHosts?.remove({ accountId: h.account_id, host: h.host });
        await migrator.query('DELETE FROM brand_hosts WHERE account_id = $1 AND host = $2', [h.account_id, h.host]);
      });
    }
    for (const h of wanted.rows) {
      if (doneKeys.has(key(h))) continue;
      await each(`provision ${key(h)}`, () => provision(h));
    }
  }

  async function provision(h: HostRow & { kind: 'app' | 'portal'; subAccountId?: string }): Promise<void> {
    if (options.signInHosts) {
      const left = await migrator.query<{ account_id: string }>(
        `SELECT DISTINCT h.account_id FROM identity.hosts h
          WHERE h.host = $1 AND h.account_id <> $2 AND h.removed_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM identity.hosts l WHERE l.host = $1 AND l.removed_at IS NULL)`,
        [h.host, h.account_id],
      );
      for (const r of left.rows) await options.signInHosts.remove({ accountId: r.account_id, host: h.host });
    }
    const clients = options.signInHosts ? await options.signInHosts.add({ accountId: h.account_id, host: h.host, kind: h.kind }) : clientsFor(h.host, h.kind);
    await provisionBrandHost(migrator, { accountId: h.account_id, brandId: h.brand_id, host: h.host, kind: h.kind, clients, ...(h.subAccountId === undefined ? {} : { subAccountId: h.subAccountId }) });
    await migrator.query(
      'INSERT INTO brand_hosts (account_id, host, brand_id) VALUES ($1, $2, $3) ON CONFLICT (account_id, host) DO UPDATE SET brand_id = EXCLUDED.brand_id',
      [h.account_id, h.host, h.brand_id],
    );
  }

  async function edgePass(edge: EdgeProvider): Promise<void> {
    const found = await migrator.query<HostRow & { kind: 'app' | 'domain'; neutral: boolean }>(
      `SELECT s.account_id, s.brand_id, s.neutral_host AS host, 'app' AS kind, true AS neutral FROM brand_settings s WHERE s.deleted_at IS NULL
       UNION
       SELECT d.account_id, d.brand_id, d.host, 'domain' AS kind, false FROM brand_serving_domains d
        WHERE d.removed_at IS NULL AND d.status = 'verified' AND d.purpose <> 'email'
          AND NOT EXISTS (SELECT 1 FROM brand_settings s WHERE s.account_id = d.account_id AND s.brand_id = d.brand_id AND s.deleted_at IS NOT NULL)`,
    );
    const wanted = { rows: withNeutralPortals(found.rows) };
    const bound = await migrator.query<HostRow & { certificate: 'pending' | 'issued' }>('SELECT account_id, brand_id, host, certificate FROM brand_edge_hosts');
    const key = (r: HostRow) => `${r.account_id} ${r.host}`;
    const wantedKeys = new Set(wanted.rows.map(key));
    const boundBy = new Map(bound.rows.map((r) => [key(r), r]));
    for (const b of bound.rows) {
      if (wantedKeys.has(key(b))) continue;
      await each(`unbind ${key(b)}`, async () => {
        await edge.unbind(b.host);
        await migrator.query('DELETE FROM brand_edge_hosts WHERE account_id = $1 AND host = $2', [b.account_id, b.host]);
      });
    }
    for (const w of wanted.rows) {
      const was = boundBy.get(key(w));
      if (was?.certificate === 'issued') continue;
      await each(`bind ${key(w)}`, async () => {
        const at = await edge.bind(w.host);
        await migrator.query(
          `INSERT INTO brand_edge_hosts (account_id, host, brand_id, certificate) VALUES ($1, $2, $3, $4)
           ON CONFLICT (account_id, host) DO UPDATE SET brand_id = EXCLUDED.brand_id, certificate = EXCLUDED.certificate`,
          [w.account_id, w.host, w.brand_id, at.certificate],
        );
        if (at.certificate === 'issued') {
          await migrator.query(
            "UPDATE brand_domains SET certificate = 'issued', version = version + 1 WHERE account_id = $1 AND host = $2 AND removed_at IS NULL AND certificate = 'issuing'",
            [w.account_id, w.host],
          );
        }
      });
    }
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await pass();
    } catch (error) {
      options.onError?.(error);
    }
    if (options.edge) {
      try {
        await edgePass(options.edge);
      } catch (error) {
        options.onError?.(error);
      }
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
    wake: () => run(),
    async pending(host) {
      const name = host.toLowerCase();
      const { rows } = await migrator.query<{ yes: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM brand_settings WHERE deleted_at IS NULL AND neutral_host = $1) AS yes',
        [name],
      );
      const yes = rows[0]?.yes === true;
      if (yes) void run();
      return yes;
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (running) await running.catch(() => undefined);
    },
  };
}
