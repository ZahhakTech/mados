// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { apart, secrets, type TenantDatabase } from '@mados/db';
import type { LookupResult, SendProvider, SendResult } from '@mados/engine';
import type { TenantContext } from '@mados/tools';
import type pg from 'pg';
import { SOCIAL_TOKEN, contentOf, versionFor } from '../marketing/common.ts';
import type { SocialPayload } from '../providers.ts';
import type { Comments } from './comments.ts';
import type { Keeper } from './grants.ts';
import { Trouble, Unreached, obj } from './http.ts';
import { RESTAGE, beforeWrite, type Access, type Committed, type LiveNetwork } from './live.ts';

const SYSTEM: TenantContext['principal'] = { kind: 'system', id: 'social-networks' };
const STAGE_LIMIT_MS = 45 * 60_000;
const STAGE_TRIES = 5;
const STAGED_KEEP_MS = 6 * 60 * 60_000;
export const SOCIAL_SEND_TIMEOUT_MS = 20_000;

interface Staging {
  hash: string;
  network: string;
  state: 'staging' | 'ready' | 'failed';
  staged?: unknown;
  error?: unknown;
  at: number;
}

interface StageRow {
  sub_account_id: string;
  account_id: string;
  id: string;
  network: string;
  account_ref: string;
  state: Record<string, unknown>;
  sent_as: string | null;
  status: string;
  created_at: Date;
}

export interface SocialProviderOptions {
  system: pg.Pool;
  db: TenantDatabase;
  keeper: Keeper;
  networks: readonly LiveNetwork[];
  now: () => number;
  onError?: (error: unknown) => void;
  comments?: Comments;
}

export function accountReferences(system: pg.Pool, db: TenantDatabase): (subAccountId: string, network: string, ref: string) => Promise<{ place: { accountId: string; subAccountId: string }; reference: string } | null> {
  const asSystem = (place: { accountId: string; subAccountId: string }): TenantContext => ({ ...place, principal: SYSTEM, permissionVersion: 1 });
  return async (subAccountId, network, ref) => {
    const { rows } = await system.query<{ account_id: string; token_secret_id: string | null }>(
      `SELECT account_id, token_secret_id FROM social_accounts WHERE sub_account_id = $1 AND network = $2 AND external_ref = $3 AND status = 'connected'`,
      [subAccountId, network, ref],
    );
    const row = rows[0];
    if (!row || row.token_secret_id === null) return null;
    const place = { accountId: row.account_id, subAccountId };
    const secretId = row.token_secret_id;
    const reference = await db.withTenantClient(asSystem(place), (client) => secrets.get(client, secretId, SOCIAL_TOKEN));
    return reference === null ? null : { place, reference };
  };
}

export function referenceHolders(system: pg.Pool, db: TenantDatabase): (network: string, reference: string) => Promise<number> {
  return async (network, reference) => {
    const { rows } = await system.query<{ account_id: string; sub_account_id: string; token_secret_id: string }>(
      `SELECT account_id, sub_account_id, token_secret_id FROM social_accounts WHERE network = $1 AND status = 'connected' AND token_secret_id IS NOT NULL`,
      [network],
    );
    let held = 0;
    for (const row of rows) {
      const place = { accountId: row.account_id, subAccountId: row.sub_account_id };
      const found = await db.withTenantClient({ ...place, principal: SYSTEM, permissionVersion: 1 }, (client) => secrets.get(client, row.token_secret_id, SOCIAL_TOKEN));
      if (found === reference) held++;
    }
    return held;
  };
}

export function socialProvider(options: SocialProviderOptions): SendProvider {
  const { system, db, keeper, now } = options;
  const byName = new Map(options.networks.map((n) => [n.name, n]));
  const staging = new Map<string, Staging>();
  const failures = new Map<string, number>();

  const accountOf = accountReferences(system, db);

  function accessOf(network: LiveNetwork, reference: string, got: { grant: Access['grant']; tokens: Access['tokens'] }): Access {
    return {
      grant: got.grant,
      tokens: got.tokens,
      async renew() {
        const again = await keeper.tokens(reference, network.policy);
        if (again === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
        return again.tokens;
      },
    };
  }

  function sweep(): void {
    const t = now();
    for (const [ref, entry] of staging) if (t - entry.at > STAGED_KEEP_MS) staging.delete(ref);
  }

  async function keepStage(place: { accountId: string; subAccountId: string }, ref: string, network: string, accountRef: string, state: Readonly<Record<string, unknown>>): Promise<void> {
    await system.query(
      `INSERT INTO social_stages (sub_account_id, account_id, id, network, account_ref, state, status) VALUES ($1, $2, $3, $4, $5, $6, 'committing')
       ON CONFLICT (sub_account_id, account_id, id) DO UPDATE SET network = EXCLUDED.network, account_ref = EXCLUDED.account_ref,
         state = social_stages.state || EXCLUDED.state, status = 'committing', sent_as = NULL, post_id = NULL, reason = NULL, updated_at = now()`,
      [place.subAccountId, place.accountId, ref, network, accountRef, JSON.stringify(state)],
    );
  }

  async function settleStage(ref: string, outcome: { processing: string } | { accepted: string | null; url?: string } | 'drop'): Promise<void> {
    if (outcome === 'drop') {
      await system.query(`DELETE FROM social_stages WHERE id = $1`, [ref]);
      return;
    }
    if ('processing' in outcome) await system.query(`UPDATE social_stages SET status = 'processing', sent_as = $2, updated_at = now() WHERE id = $1`, [ref, outcome.processing]);
    else await system.query(`UPDATE social_stages SET state = $3, sent_as = $2, updated_at = now() WHERE id = $1 AND status = 'committing'`, [ref, outcome.accepted, JSON.stringify({ accepted: true, url: outcome.url })]);
  }

  function startStaging(ref: string, hash: string, network: LiveNetwork, access: Access, accountRef: string, payload: SocialPayload): void {
    const entry: Staging = { hash, network: network.name, state: 'staging', at: now() };
    staging.set(ref, entry);
    void apart(() => network.stage(access, accountRef, payload, AbortSignal.timeout(STAGE_LIMIT_MS))).then(
      (staged) => {
        if (staging.get(ref) !== entry) return;
        entry.state = 'ready';
        entry.staged = staged;
        entry.at = now();
      },
      (error: unknown) => {
        if (staging.get(ref) !== entry) return;
        entry.state = 'failed';
        entry.error = error;
        entry.at = now();
        if (!(error instanceof Trouble) && !(error instanceof Unreached)) options.onError?.(error);
      },
    );
  }

  function stagingFailed(ref: string, error: unknown): SendResult {
    staging.delete(ref);
    const passing = error instanceof Unreached || (error instanceof Trouble && (error.kind === 'unavailable' || error.kind === 'throttled'));
    if (!passing) {
      failures.delete(ref);
      return beforeWrite(error);
    }
    const tries = (failures.get(ref) ?? 0) + 1;
    failures.set(ref, tries);
    if (tries >= STAGE_TRIES) {
      failures.delete(ref);
      return { status: 'refused', reason: `The network could not take the post's media after ${tries} tries: ${error instanceof Error ? error.message : String(error)}` };
    }
    const hinted = error instanceof Trouble ? error.retryAfterSeconds : undefined;
    return { status: 'throttled', retryAfterSeconds: Math.max(hinted ?? 0, 15 * 2 ** tries) };
  }

  return {
    timeoutMs: SOCIAL_SEND_TIMEOUT_MS,
    async send(request, sendOptions) {
      sweep();
      let payload: SocialPayload;
      try {
        payload = JSON.parse(request.body) as SocialPayload;
      } catch {
        return { status: 'refused', reason: 'The post could not be read.' };
      }
      const network = byName.get(payload.network);
      if (!network) return { status: 'refused', reason: `${payload.network} cannot be posted to from this server.` };
      if (request.subAccountId === undefined || request.account === undefined) return { status: 'refused', reason: 'The post names no social account.' };
      const account = await accountOf(request.subAccountId, network.name, request.account);
      if (!account) return { status: 'refused', reason: `The ${network.label} account is no longer connected here.` };
      let access: Access;
      try {
        const got = await keeper.tokens(account.reference, network.policy, { wait: false });
        if (got === 'refreshing') return { status: 'throttled', retryAfterSeconds: 5 };
        access = accessOf(network, account.reference, got);
      } catch (error) {
        return beforeWrite(error);
      }
      const hash = createHash('sha256').update(request.body).digest('hex');
      const entry = staging.get(request.ref);
      if (!entry || entry.hash !== hash || entry.network !== network.name) {
        startStaging(request.ref, hash, network, access, request.account, payload);
        return { status: 'throttled', retryAfterSeconds: Math.max(5, network.stageSeconds(payload)) };
      }
      if (entry.state === 'staging') return { status: 'throttled', retryAfterSeconds: Math.max(5, Math.min(60, Math.ceil(network.stageSeconds(payload) / 2))) };
      if (entry.state === 'failed') return stagingFailed(request.ref, entry.error);
      failures.delete(request.ref);
      let committed: Committed;
      try {
        await keepStage(account.place, request.ref, network.name, request.account, { sentText: payload.text });
        committed = await network.commit(access, request.account, entry.staged, payload, {
          mayWrite: sendOptions.mayWrite,
          remember: (state) => keepStage(account.place, request.ref, network.name, request.account ?? '', state),
        });
      } catch (error) {
        if (error instanceof Trouble && error.code === RESTAGE) {
          staging.delete(request.ref);
          await settleStage(request.ref, 'drop');
          return { status: 'throttled', retryAfterSeconds: 5 };
        }
        staging.delete(request.ref);
        await settleStage(request.ref, 'drop').catch((e: unknown) => options.onError?.(e));
        return beforeWrite(error);
      }
      const result = committed.result;
      if (result.status === 'uncertain') return result;
      if (result.status === 'not_written') {
        await settleStage(request.ref, 'drop').catch((e: unknown) => options.onError?.(e));
        return result;
      }
      staging.delete(request.ref);
      if (result.status === 'sent') {
        const receipt = committed.processing === true && result.providerId !== undefined ? { processing: result.providerId } : { accepted: result.providerId ?? null, ...(committed.url && { url: committed.url }) };
        await settleStage(request.ref, receipt).catch((e: unknown) => options.onError?.(e));
      } else await settleStage(request.ref, 'drop').catch((e: unknown) => options.onError?.(e));
      const comment = payload.firstComment?.trim() ?? '';
      if (result.status === 'sent' && result.providerId !== undefined && committed.processing !== true && comment !== '' && network.comment && options.comments) {
        await options.comments.queue(account.place, network, access, { ref: request.ref, accountRef: request.account, postId: result.providerId, body: comment }).catch((e: unknown) => options.onError?.(e));
      }
      return result;
    },

    async lookup(ref): Promise<LookupResult> {
      try {
        const { rows } = await system.query<StageRow>('SELECT * FROM social_stages WHERE id = $1', [ref]);
        const row = rows[0];
        if (!row) return false;
        if (row.status === 'processing' || row.status === 'published' || obj(row.state)['accepted'] === true) return row.sent_as === null ? true : { providerId: row.sent_as };
        if (row.status === 'failed') return false;
        const network = byName.get(row.network);
        if (!network) return null;
        const account = await accountOf(row.sub_account_id, row.network, row.account_ref);
        if (!account) return null;
        const got = await keeper.tokens(account.reference, network.policy);
        if (got === 'refreshing') return null;
        const sent = obj(row.state)['sentText'];
        const held = await payloadOf(row);
        const payload = held !== null && typeof sent === 'string' ? { ...held, text: sent } : held;
        const found = await network.find(accessOf(network, account.reference, got), row.account_ref, obj(row.state), payload, row.created_at.getTime());
        if (found === true || (found && typeof found === 'object' && 'providerId' in found)) {
          await settleStage(ref, { accepted: found === true ? null : found.providerId, ...(found !== true && 'url' in found && { url: found.url }) });
        } else if (found === false) await settleStage(ref, 'drop');
        return found;
      } catch (error) {
        if (!(error instanceof Trouble) && !(error instanceof Unreached)) options.onError?.(error);
        return null;
      }
    },
  };

  async function payloadOf(row: StageRow): Promise<SocialPayload | null> {
    const { rows } = await system.query<{ content: unknown; social_account_id: string; campaign_id: string }>(
      `SELECT c.content, t.social_account_id, t.campaign_id FROM campaign_targets t JOIN campaigns c ON c.sub_account_id = t.sub_account_id AND c.account_id = t.account_id AND c.id = t.campaign_id
        WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = $3`,
      [row.sub_account_id, row.account_id, row.id],
    );
    const found = rows[0];
    if (!found) return null;
    const v = versionFor(contentOf({ id: found.campaign_id, version: 1, content: found.content }), found.social_account_id, byName.get(row.network)?.rules.firstComment ?? false);
    return { network: row.network, text: v.text, media: v.media.map((m) => ({ url: m.url, kind: m.kind })), link: v.link, firstComment: v.firstComment };
  }
}
