// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export const HANDLE_PREFIX = 'mrt_';

export interface RefreshChain {
  accountId: string;
  id: string;
  host: string;
  clientId: string;
  subject: string;
  refreshToken: string;
  ended: boolean;
  handleSha256: string;
  presented: 'current' | 'previous' | 'spent';
}

export interface RefreshChains {
  start(o: { host: string; clientId: string; subject: string; refreshToken: string }): Promise<string | null>;
  find(handle: string): Promise<RefreshChain | null>;
  renew(chain: RefreshChain, refreshToken: string, answer: Record<string, unknown>): Promise<{ handle: string | null; ended: boolean }>;
  replay(chain: RefreshChain): Promise<Record<string, unknown> | 'ended' | 'moved' | null>;
  end(chain: Pick<RefreshChain, 'accountId' | 'id'>): Promise<void>;
  clientKind(chain: Pick<RefreshChain, 'accountId' | 'host' | 'clientId'>): Promise<string>;
}

const GRACE = '30 seconds';

const SPENT_KEPT = 50;

type Presented = 'current' | 'previous' | 'spent';

const sha256hex = (text: string) => createHash('sha256').update(text).digest('hex');
const newHandle = () => `${HANDLE_PREFIX}${randomBytes(32).toString('base64url')}`;

export function refreshChains(options: { pool: Pool; sealKey: Buffer; now?: () => number }): RefreshChains {
  const key = createHmac('sha256', options.sealKey).update('identity.refresh-chains').digest();
  const now = options.now ?? Date.now;
  const seal = (value: string): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
  };
  const open = (sealed: string): string => {
    const [iv = '', tag = '', body = ''] = sealed.split('.');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  };

  const ENDED = `(
      NOT EXISTS (SELECT 1 FROM identity.hosts h WHERE h.account_id = c.account_id AND h.host = c.host AND h.removed_at IS NULL)
      OR EXISTS (
        SELECT 1 FROM identity.hosts h
         WHERE h.account_id = c.account_id AND h.host = c.host AND h.removed_at IS NULL AND h.kind = 'portal'
           AND NOT EXISTS (SELECT 1 FROM public.memberships_member_subject(c.host, c.subject) m WHERE m.sessions_ended_at IS NULL OR m.sessions_ended_at <= c.started_at))
      OR EXISTS (
        SELECT 1 FROM identity.subjects s JOIN public.users u ON u.account_id = s.account_id AND u.id = s.user_id
         WHERE s.account_id = c.account_id AND s.subject = c.subject AND (u.sessions_ended_at > c.started_at OR u.deactivated_at IS NOT NULL)))`;

  return {
    async start(o) {
      const { rows } = await options.pool.query<{ account_id: string }>('SELECT account_id FROM identity.hosts WHERE host = $1 AND removed_at IS NULL', [o.host]);
      const accountId = rows[0]?.account_id;
      if (accountId === undefined) return null;
      const handle = newHandle();
      await options.pool.query(
        `INSERT INTO identity.refresh_chains (account_id, id, host, client_id, subject, started_at, handle_sha256, sealed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [accountId, randomUUID(), o.host, o.clientId, o.subject, new Date(now()), sha256hex(handle), seal(o.refreshToken)],
      );
      return handle;
    },

    async find(handle) {
      if (!handle.startsWith(HANDLE_PREFIX)) return null;
      const sha = sha256hex(handle);
      const { rows } = await options.pool.query<{ account_id: string; id: string; host: string; client_id: string; subject: string; sealed: string; ended: boolean; presented: Presented }>(
        `SELECT c.account_id, c.id, c.host, c.client_id, c.subject, c.sealed, ${ENDED} AS ended,
                CASE WHEN c.handle_sha256 = $1 THEN 'current'
                     WHEN c.previous_handle_sha256 = $1 AND c.renewed_at > now() - interval '${GRACE}' THEN 'previous'
                     ELSE 'spent' END AS presented
           FROM identity.refresh_chains c
          WHERE (c.handle_sha256 = $1 OR c.previous_handle_sha256 = $1 OR c.spent_handles @> ARRAY[$1]) AND c.ended_at IS NULL`,
        [sha],
      );
      const row = rows[0];
      if (!row) return null;
      return { accountId: row.account_id, id: row.id, host: row.host, clientId: row.client_id, subject: row.subject, refreshToken: open(row.sealed), ended: row.ended, handleSha256: sha, presented: row.presented };
    },

    async renew(chain, refreshToken, answer) {
      const handle = newHandle();
      if (chain.presented === 'spent') return { handle: null, ended: true };
      const viaPrevious = chain.presented === 'previous';
      const { rowCount } = await options.pool.query(
        `UPDATE identity.refresh_chains c
            SET spent_handles = (ARRAY[c.handle_sha256] || c.spent_handles)[1:${SPENT_KEPT}],
                previous_handle_sha256 = ${viaPrevious ? 'NULL' : 'c.handle_sha256'}, handle_sha256 = $3, sealed = $4, answer_sealed = $6, renewed_at = now()
          WHERE c.account_id = $1 AND c.id = $2
            AND ${viaPrevious ? `c.previous_handle_sha256 = $5 AND c.renewed_at > now() - interval '${GRACE}'` : 'c.handle_sha256 = $5'}
            AND c.ended_at IS NULL AND NOT ${ENDED}`,
        [chain.accountId, chain.id, sha256hex(handle), seal(refreshToken), chain.handleSha256, seal(JSON.stringify({ ...answer, refresh_token: handle }))],
      );
      if (rowCount === 1) return { handle, ended: false };
      const { rows } = await options.pool.query<{ ended: boolean }>(`SELECT c.ended_at IS NOT NULL OR ${ENDED} AS ended FROM identity.refresh_chains c WHERE c.account_id = $1 AND c.id = $2`, [chain.accountId, chain.id]);
      return { handle: null, ended: rows[0]?.ended !== false };
    },

    async replay(chain) {
      if (chain.presented !== 'previous') return 'moved';
      const { rows } = await options.pool.query<{ answer_sealed: string | null; ended: boolean; within: boolean }>(
        `SELECT c.answer_sealed, c.ended_at IS NOT NULL OR ${ENDED} AS ended,
                c.previous_handle_sha256 = $3 AND c.renewed_at > now() - interval '${GRACE}' AS within
           FROM identity.refresh_chains c WHERE c.account_id = $1 AND c.id = $2`,
        [chain.accountId, chain.id, chain.handleSha256],
      );
      const row = rows[0];
      if (!row || row.ended) return 'ended';
      if (row.within !== true) return 'moved';
      if (row.answer_sealed === null) return null;
      return JSON.parse(open(row.answer_sealed)) as Record<string, unknown>;
    },

    async clientKind(chain) {
      const { rows } = await options.pool.query<{ kind: string }>(
        `SELECT coalesce(
           (SELECT surface FROM identity.clients WHERE account_id = $1 AND client_id = $3 LIMIT 1),
           (SELECT 'app' FROM identity.app_client_links WHERE account_id = $1 AND host = $2 AND (app_client_id = $3 OR service_client_id = $3) LIMIT 1),
           (SELECT 'assistant' FROM identity.mcp_clients WHERE account_id = $1 AND host = $2 AND (client_id = $3 OR service_client_id = $3) LIMIT 1),
           'unknown') AS kind`,
        [chain.accountId, chain.host, chain.clientId],
      );
      return rows[0]?.kind ?? 'unknown';
    },

    async end(chain) {
      await options.pool.query('UPDATE identity.refresh_chains SET ended_at = now() WHERE account_id = $1 AND id = $2 AND ended_at IS NULL', [chain.accountId, chain.id]);
    },
  };
}
