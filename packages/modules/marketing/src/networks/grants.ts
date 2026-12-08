// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { apart, secrets, type TenantDatabase } from '@mados/db';
import type { TenantContext } from '@mados/tools';
import type pg from 'pg';
import { Trouble, pause } from './http.ts';

export const GRANT_SECRET = 'marketing.social-grant';
const SYSTEM: TenantContext['principal'] = { kind: 'system', id: 'social-networks' };
const PREFIX = 'grant:';
const LEASE_SECONDS = 120;
const LEASE_MARGIN_MS = 10_000;
const WAIT_MS = 20_000;

export interface Tokens {
  access: string;
  refresh: string | null;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  extra?: Readonly<Record<string, string>>;
}

export interface GrantPlace {
  accountId: string;
  subAccountId: string;
}

export interface Grant {
  id: string;
  place: GrantPlace;
  network: string;
  subject: string;
  refs: readonly string[];
  app: string;
}

export interface RefreshPolicy {
  label: string;
  app: string | null;
  due(tokens: Tokens, now: number): boolean;
  refresh(tokens: Tokens): Promise<Tokens>;
}

export interface Keeper {
  keep(place: GrantPlace, input: { network: string; subject: string; refs: readonly string[]; tokens: Tokens; app: string }): Promise<string>;
  tokens(reference: string, policy: RefreshPolicy, options?: { wait?: boolean }): Promise<{ grant: Grant; tokens: Tokens } | 'refreshing'>;
  release(reference: string, revoke: (tokens: Tokens) => Promise<void>): Promise<void>;
  grant(reference: string): Promise<Grant | null>;
  dropOlder(place: GrantPlace, network: string, ms: number): Promise<void>;
  previous(place: GrantPlace, network: string, subject: string): Promise<Tokens | null>;
}

export function fingerprint(clientId: string): string {
  return createHash('sha256').update(clientId).digest('hex').slice(0, 16);
}

interface Row {
  id: string;
  account_id: string;
  sub_account_id: string;
  network: string;
  subject: string;
  refs: string[];
  holders: number;
  secret_id: string | null;
  app: string;
  status: string;
  status_reason: string | null;
}

export interface KeeperOptions {
  system: pg.Pool;
  db: TenantDatabase;
  now: () => number;
  onError?: (error: unknown) => void;
}

export function createKeeper(options: KeeperOptions): Keeper {
  const { system, db, now } = options;
  const opened = new Map<string, Tokens>();
  const running = new Map<string, Promise<Tokens>>();
  const asSystem = (place: GrantPlace): TenantContext => ({ accountId: place.accountId, subAccountId: place.subAccountId, principal: SYSTEM, permissionVersion: 1 });
  const placeOf = (row: Row): GrantPlace => ({ accountId: row.account_id, subAccountId: row.sub_account_id });
  const grantOf = (row: Row): Grant => ({ id: row.id, place: placeOf(row), network: row.network, subject: row.subject, refs: row.refs, app: row.app });

  const idOf = (reference: string): string | null => {
    if (!reference.startsWith(PREFIX)) return null;
    const id = reference.slice(PREFIX.length);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
  };

  async function load(id: string): Promise<Row | null> {
    const { rows } = await system.query<Row>('SELECT * FROM social_grants WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  async function open(row: Row): Promise<Tokens> {
    const secretId = row.secret_id;
    if (secretId === null) throw new Trouble('revoked', row.status_reason ?? 'The sign-in was given back.');
    const known = opened.get(secretId);
    if (known) return known;
    const value = await db.withTenantClient(asSystem(placeOf(row)), (client) => secrets.get(client, secretId, GRANT_SECRET));
    if (value === null) throw new Trouble('revoked', 'The sign-in could not be read; connect the account again.');
    const tokens = JSON.parse(value) as Tokens;
    opened.set(secretId, tokens);
    return tokens;
  }

  async function markRevoked(row: Row, reason: string, owner: string | null): Promise<void> {
    await db.withTenantClient(asSystem(placeOf(row)), async (client) => {
      const { rows } = await client.query<{ secret_id: string | null }>(
        `SELECT secret_id FROM social_grants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND status = 'live' AND ($4::uuid IS NULL OR lease_owner = $4) FOR UPDATE`,
        [row.sub_account_id, row.account_id, row.id, owner],
      );
      const held = rows[0];
      if (!held) return;
      await client.query(
        `UPDATE social_grants SET status = 'revoked', status_reason = $4, secret_id = NULL, lease_owner = NULL, lease_until = NULL, version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [row.sub_account_id, row.account_id, row.id, reason.slice(0, 1000)],
      );
      if (held.secret_id !== null) await secrets.delete(client, held.secret_id);
    });
  }

  async function claim(id: string): Promise<string | null> {
    const owner = randomUUID();
    const { rowCount } = await system.query(
      `UPDATE social_grants SET lease_owner = $2, lease_until = now() + make_interval(secs => $3)
        WHERE id = $1 AND status = 'live' AND (lease_until IS NULL OR lease_until <= now())`,
      [id, owner, LEASE_SECONDS],
    );
    return rowCount === 1 ? owner : null;
  }

  async function release(id: string, owner: string): Promise<void> {
    await system.query('UPDATE social_grants SET lease_owner = NULL, lease_until = NULL WHERE id = $1 AND lease_owner = $2', [id, owner]);
  }

  async function refreshHere(row: Row, policy: RefreshPolicy): Promise<Tokens> {
    const owner = await claim(row.id);
    if (owner === null) return waitForOther(row, policy);
    try {
      const fresh = await load(row.id);
      if (!fresh || fresh.status !== 'live') throw new Trouble('revoked', fresh?.status_reason ?? 'The sign-in was given back.');
      const current = await open(fresh);
      if (!policy.due(current, now())) return current;
      if (policy.app !== null && fresh.app !== policy.app) {
        throw new Trouble(
          'revoked',
          `This server's ${policy.label} app is not the one that connected this account, so its sign-in cannot be renewed here. Connect the account again.`,
        );
      }
      let next: Tokens;
      try {
        next = await policy.refresh(current);
      } catch (error) {
        if (error instanceof Trouble && error.code === 'invalid_client') {
          const ours = new Trouble('unavailable', `${policy.label}: this server's app was refused renewing a sign-in (invalid_client); fix its client id and secret.`, { code: 'invalid_client' });
          options.onError?.(ours);
          throw ours;
        }
        if (error instanceof Trouble && error.kind === 'revoked') await markRevoked(fresh, error.message, owner);
        throw error;
      }
      const kept: Tokens = { ...next, refresh: next.refresh ?? current.refresh, refreshExpiresAt: next.refresh === null ? current.refreshExpiresAt : next.refreshExpiresAt };
      await db.withTenantClient(asSystem(placeOf(fresh)), async (client) => {
        const { rows } = await client.query<{ secret_id: string | null; left_ms: number }>(
          `SELECT secret_id, extract(epoch FROM (lease_until - now())) * 1000 AS left_ms FROM social_grants WHERE id = $1 AND lease_owner = $2 AND status = 'live' FOR UPDATE`,
          [fresh.id, owner],
        );
        const held = rows[0];
        if (!held || Number(held.left_ms) < LEASE_MARGIN_MS) throw new Trouble('unavailable', `The ${policy.label} sign-in was being renewed elsewhere; try again in a moment.`);
        const secretId = await secrets.put(client, { purpose: GRANT_SECRET, value: JSON.stringify(kept) });
        await client.query(
          `UPDATE social_grants SET secret_id = $3, expires_at = $4, refresh_expires_at = $5, refreshed_at = now(), lease_owner = NULL, lease_until = NULL, version = version + 1
            WHERE id = $1 AND lease_owner = $2`,
          [fresh.id, owner, secretId, kept.expiresAt === null ? null : new Date(kept.expiresAt), kept.refreshExpiresAt === null ? null : new Date(kept.refreshExpiresAt)],
        );
        if (held.secret_id !== null) await secrets.delete(client, held.secret_id);
        opened.set(secretId, kept);
      });
      return kept;
    } finally {
      await release(row.id, owner).catch((error: unknown) => options.onError?.(error));
    }
  }

  async function waitForOther(row: Row, policy: RefreshPolicy): Promise<Tokens> {
    for (let waited = 0; waited < WAIT_MS; waited += 500) {
      await pause(500);
      const fresh = await load(row.id);
      if (!fresh || fresh.status !== 'live') throw new Trouble('revoked', fresh?.status_reason ?? 'The sign-in was given back.');
      const tokens = await open(fresh);
      if (!policy.due(tokens, now())) return tokens;
      const { rows } = await system.query<{ free: boolean }>('SELECT lease_until IS NULL OR lease_until <= now() AS free FROM social_grants WHERE id = $1', [row.id]);
      if (rows[0]?.free === true) return refreshHere(fresh, policy);
    }
    throw new Trouble('unavailable', `The ${policy.label} sign-in is being renewed; try again in a moment.`);
  }

  function refreshOnce(row: Row, policy: RefreshPolicy): Promise<Tokens> {
    const known = running.get(row.id);
    if (known) return known;
    const work = refreshHere(row, policy).finally(() => running.delete(row.id));
    running.set(row.id, work);
    return work;
  }

  return {
    async keep(place, input) {
      if (input.refs.length === 0) throw new Error('a grant connects at least one account');
      const id = randomUUID();
      await db.withTenantClient(asSystem(place), async (client) => {
        const secretId = await secrets.put(client, { purpose: GRANT_SECRET, value: JSON.stringify(input.tokens) });
        const { rows: older } = await client.query<Row>(
          `SELECT * FROM social_grants WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND subject = $4 AND status = 'live' FOR UPDATE`,
          [place.subAccountId, place.accountId, input.network, input.subject],
        );
        for (const old of older) {
          const overlap = old.refs.filter((r) => input.refs.includes(r));
          if (overlap.length === 0) continue;
          const refs = old.refs.filter((r) => !overlap.includes(r));
          const holders = Math.max(0, old.holders - overlap.length);
          if (refs.length === 0 || holders === 0) {
            await client.query(`UPDATE social_grants SET status = 'revoked', status_reason = 'A newer sign-in replaced it.', secret_id = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
              place.subAccountId,
              place.accountId,
              old.id,
            ]);
            if (old.secret_id !== null) await secrets.delete(client, old.secret_id);
          } else {
            await client.query('UPDATE social_grants SET refs = $4, holders = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
              place.subAccountId,
              place.accountId,
              old.id,
              refs,
              holders,
            ]);
          }
        }
        await client.query(
          `INSERT INTO social_grants (sub_account_id, account_id, id, network, subject, refs, holders, secret_id, expires_at, refresh_expires_at, app, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'live')`,
          [
            place.subAccountId,
            place.accountId,
            id,
            input.network,
            input.subject,
            [...input.refs],
            input.refs.length,
            secretId,
            input.tokens.expiresAt === null ? null : new Date(input.tokens.expiresAt),
            input.tokens.refreshExpiresAt === null ? null : new Date(input.tokens.refreshExpiresAt),
            input.app,
          ],
        );
        opened.set(secretId, input.tokens);
      });
      return `${PREFIX}${id}`;
    },

    async tokens(reference, policy, opts = {}) {
      const id = idOf(reference);
      const row = id === null ? null : await load(id);
      if (!row) throw new Trouble('revoked', 'The account was connected another way; connect it again.');
      if (row.status !== 'live') throw new Trouble('revoked', row.status_reason ?? 'The sign-in was given back.');
      const tokens = await open(row);
      if (!policy.due(tokens, now())) return { grant: grantOf(row), tokens };
      if (opts.wait === false) {
        const work = apart(() => refreshOnce(row, policy));
        void work.catch((error: unknown) => {
          if (!(error instanceof Trouble)) options.onError?.(error);
        });
        if (tokens.expiresAt !== null && tokens.expiresAt <= now() + 60_000) return 'refreshing';
        return { grant: grantOf(row), tokens };
      }
      return { grant: grantOf(row), tokens: await refreshOnce(row, policy) };
    },

    async release(reference, revoke) {
      const id = idOf(reference);
      const row = id === null ? null : await load(id);
      if (!row || row.status !== 'live') return;
      const last = await db.withTenantClient(asSystem(placeOf(row)), async (client): Promise<Tokens | null> => {
        const { rows } = await client.query<Row>('SELECT * FROM social_grants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [row.sub_account_id, row.account_id, row.id]);
        const locked = rows[0];
        if (!locked || locked.status !== 'live') return null;
        if (locked.holders > 1) {
          await client.query('UPDATE social_grants SET holders = holders - 1, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [row.sub_account_id, row.account_id, row.id]);
          return null;
        }
        const value = locked.secret_id === null ? null : await secrets.get(client, locked.secret_id, GRANT_SECRET);
        await client.query(`UPDATE social_grants SET holders = 0, status = 'revoked', status_reason = 'Disconnected.', secret_id = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
          row.sub_account_id,
          row.account_id,
          row.id,
        ]);
        if (locked.secret_id !== null) {
          await secrets.delete(client, locked.secret_id);
          opened.delete(locked.secret_id);
        }
        return value === null ? null : (JSON.parse(value) as Tokens);
      });
      if (last === null) return;
      const { rows: others } = await system.query<{ id: string }>(`SELECT id FROM social_grants WHERE subject = $1 AND app = $2 AND status = 'live' AND id <> $3 LIMIT 1`, [row.subject, row.app, row.id]);
      if (others.length > 0) return;
      await revoke(last).catch((error: unknown) => options.onError?.(error));
    },

    async grant(reference) {
      const id = idOf(reference);
      const row = id === null ? null : await load(id);
      return row ? grantOf(row) : null;
    },

    async dropOlder(place, network, ms) {
      await db.withTenantClient(asSystem(place), async (client) => {
        const { rows } = await client.query<{ id: string; secret_id: string | null }>(
          `UPDATE social_grants SET holders = 0, status = 'revoked', status_reason = 'Nobody chose from it.', secret_id = NULL, version = version + 1
            FROM (SELECT id, secret_id FROM social_grants WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND status = 'live' AND created_at < now() - make_interval(secs => $4) FOR UPDATE) old
            WHERE social_grants.sub_account_id = $1 AND social_grants.account_id = $2 AND social_grants.id = old.id RETURNING old.id, old.secret_id`,
          [place.subAccountId, place.accountId, network, ms / 1000],
        );
        for (const row of rows) {
          if (row.secret_id === null) continue;
          await secrets.delete(client, row.secret_id);
          opened.delete(row.secret_id);
        }
      });
    },

    async previous(place, network, subject) {
      const { rows } = await system.query<Row>(
        `SELECT * FROM social_grants WHERE sub_account_id = $1 AND account_id = $2 AND network = $3 AND subject = $4 AND status = 'live' ORDER BY created_at DESC LIMIT 1`,
        [place.subAccountId, place.accountId, network, subject],
      );
      const row = rows[0];
      return row ? open(row) : null;
    },
  };
}
