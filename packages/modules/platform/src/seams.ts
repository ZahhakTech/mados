// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AgentGrant, GrantSource, GrantSpends, SendLimitSource } from '@mados/roles';
import type { AnyTool, TenantContext } from '@mados/tools';
import type { Pool } from 'pg';
import { grantSpentSql } from './grant-spent.ts';
import { SETTING_KIND, settingId } from './settings.ts';

interface GrantRow {
  id: string;
  data: {
    sponsorId: string;
    clientId: string;
    subAccountIds: string[];
    access: 'read-draft' | 'full';
    withoutTools: string[];
    spendingCap: { amountMicros: number } | null;
    expiresAt: string | null;
    status: 'active' | 'revoked' | 'ended';
    tools?: string[];
    accountScope?: boolean;
    heldSince?: string;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GrantSeams {
  lookup: {
    find(query: { accountId: string; brandId: string; userId: string; clientId: string }): Promise<{ id: string; subAccountId: string | null } | null>;
    byId(query: { accountId: string; brandId: string; userId: string; grantId: string }): Promise<{ id: string; subAccountId: string | null } | null>;
  };
  source: GrantSource & { spends: GrantSpends };
}

const drafts = (tool: AnyTool) => tool.actionClass === 'read' || /\.drafts?\b|\.draft\./.test(tool.name);

export function createGrantSeams(options: { migrator: Pool; catalog?: () => readonly AnyTool[] }): GrantSeams {
  async function liveGrant(accountId: string, brandId: string, userId: string, match: string, value: string): Promise<{ id: string; subAccountId: string | null } | null> {
    const { rows } = await options.migrator.query<GrantRow & { here: string[] }>(
      `SELECT o.id, o.data,
              ARRAY(SELECT s FROM jsonb_array_elements_text(o.data->'subAccountIds') s
                     JOIN sub_accounts sa ON sa.id = s::uuid WHERE sa.account_id = o.account_id AND sa.brand_id = $4) AS here
         FROM platform_objects o
        WHERE o.account_id = $1 AND o.kind = 'grant' AND o.user_id = $2 AND o.deleted_at IS NULL AND ${match}
          AND o.data->>'status' = 'active' AND NOT o.data ? 'heldSince'
          AND (o.data->>'accountScope' = 'true'
               OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(o.data->'subAccountIds') s
                           JOIN sub_accounts sa ON sa.id = s::uuid WHERE sa.account_id = o.account_id AND sa.brand_id = $4))
        ORDER BY o.created_at DESC LIMIT 1`,
      [accountId, userId, value, brandId],
    );
    const grant = rows[0];
    if (!grant) return null;
    const one = grant.data.accountScope !== true && grant.here.length === 1 ? (grant.here[0] ?? null) : null;
    return { id: grant.id, subAccountId: one };
  }
  return {
    lookup: {
      async find(query) {
        if (!UUID.test(query.userId)) return null;
        return liveGrant(query.accountId, query.brandId, query.userId, "o.data->>'clientId' = $3", query.clientId);
      },
      async byId(query) {
        if (!UUID.test(query.userId) || !UUID.test(query.grantId)) return null;
        return liveGrant(query.accountId, query.brandId, query.userId, 'o.id = $3::uuid', query.grantId);
      },
    },
    source: {
      async find(tenant: TenantContext) {
        if (!UUID.test(tenant.principal.id)) return null;
        const { rows } = await options.migrator.query<GrantRow>(
          `SELECT id, data FROM platform_objects WHERE account_id = $1 AND id = $2 AND kind = 'grant' AND deleted_at IS NULL`,
          [tenant.accountId, tenant.principal.id],
        );
        const grant = rows[0];
        if (!grant) return null;
        const { data } = grant;
        const listed =
          data.accountScope === true || tenant.brandId === undefined || data.subAccountIds.length === 0
            ? data.subAccountIds
            : (
                await options.migrator.query<{ id: string }>('SELECT id::text AS id FROM sub_accounts WHERE account_id = $1 AND brand_id = $2 AND id = ANY ($3::uuid[])', [
                  tenant.accountId,
                  tenant.brandId,
                  data.subAccountIds,
                ])
              ).rows.map((r) => r.id);
        const catalog = options.catalog?.();
        const tools: AgentGrant['tools'] = Array.isArray(data.tools)
          ? data.tools.filter((name) => !data.withoutTools.includes(name))
          : catalog === undefined
            ? 'all'
            : catalog.filter((tool) => (data.access === 'full' || drafts(tool)) && !data.withoutTools.includes(tool.name)).map((tool) => tool.name);
        return {
          id: grant.id,
          sponsorId: data.sponsorId,
          subAccounts: data.accountScope === true ? 'all' : data.subAccountIds.filter((id) => listed.includes(id)),
          tools,
          expiresAt: data.expiresAt === null ? null : new Date(data.expiresAt),
          revoked: data.status !== 'active' || data.heldSince !== undefined,
          spendingLeftMicros: data.spendingCap === null ? null : data.spendingCap.amountMicros,
        };
      },
      spends: grantSpends(options.migrator),
    },
  };
}

const SPENT = grantSpentSql('account_id = $1 AND grant_id = $2', '$3::uuid');

function grantSpends(migrator: Pool): GrantSpends {
  return {
    async spent(tenant, grantId, forApproval) {
      const { rows } = await migrator.query<{ spent: string }>(SPENT, [tenant.accountId, grantId, forApproval ?? null]);
      return Number(rows[0]?.spent ?? 0);
    },
    async raise({ db, grantId, approvalId }) {
      if (db === null) return;
      await db.query('SELECT public.platform_grant_spend_raise($1, $2::uuid)', [grantId, approvalId]);
    },
    async settleRaise({ db, grantId, approvalId, countedMicros }) {
      await db.query('SELECT public.platform_grant_spend_raise_settle($1, $2::uuid, $3::bigint)', [grantId, approvalId, String(countedMicros)]);
    },
    async settleRaiseEnded({ accountId, grantId, approvalId, countedMicros }) {
      const counted = Math.max(0, countedMicros);
      await migrator.query(
        `UPDATE platform_grant_spends SET amount_micros = $4 WHERE account_id = $1 AND grant_id = $2 AND key = 'approval:' || $3 AND kind = 'raise' AND amount_micros > $4`,
        [accountId, grantId, approvalId, counted],
      );
    },
    async hold({ tenant, spend, key, cost, tool }) {
      const forApproval = spend.forApproval ?? null;
      const values = [tenant.accountId, spend.grantId, key, cost.amountMicros, cost.currency, tool, forApproval];
      const insert = `INSERT INTO platform_grant_spends (account_id, grant_id, key, kind, amount_micros, currency, tool, for_approval) VALUES ($1, $2, $3, 'spend', $4, $5, $6, $7::uuid)`;
      if (spend.capMicros === null || spend.approved === true) {
        await migrator.query(insert, values);
        return { held: true };
      }
      const client = await migrator.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('platform.grant-spends:' || $1 || ':' || $2, 0))`, [tenant.accountId, spend.grantId]);
        const { rows } = await client.query<{ spent: string }>(SPENT, [tenant.accountId, spend.grantId, forApproval]);
        const left = spend.capMicros - Number(rows[0]?.spent ?? 0);
        if (cost.amountMicros > left) {
          await client.query('ROLLBACK');
          return { held: false, leftMicros: Math.max(0, left) };
        }
        await client.query(insert, values);
        await client.query('COMMIT');
        return { held: true };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async holdUpTo({ tenant, spend, key, toMicros, currency, tool, approvedWallet }) {
      const client = await migrator.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('platform.grant-spends:' || $1 || ':' || $2, 0))`, [tenant.accountId, spend.grantId]);
        const { rows: now } = await client.query<{ amount: string }>(`SELECT amount_micros::text AS amount FROM platform_grant_spends WHERE account_id = $1 AND grant_id = $2 AND key = $3 AND kind = 'spend' FOR UPDATE`, [
          tenant.accountId,
          spend.grantId,
          key,
        ]);
        const before = now[0] === undefined ? null : Number(now[0].amount);
        if (before === null || toMicros > before) {
          if (spend.capMicros !== null && spend.approved !== true) {
            const { rows } = await client.query<{ spent: string }>(SPENT, [tenant.accountId, spend.grantId, spend.forApproval ?? null]);
            const left = spend.capMicros - Number(rows[0]?.spent ?? 0);
            if (toMicros - (before ?? 0) > left) {
              await client.query('ROLLBACK');
              return { held: false, leftMicros: Math.max(0, left) };
            }
          }
          await client.query(
            `INSERT INTO platform_grant_spends (account_id, grant_id, key, kind, amount_micros, currency, tool, for_approval) VALUES ($1, $2, $3, 'spend', $4, $5, $6, $7::uuid)
             ON CONFLICT (account_id, grant_id, key) DO UPDATE SET amount_micros = EXCLUDED.amount_micros`,
            [tenant.accountId, spend.grantId, key, toMicros, currency, tool, spend.forApproval ?? null],
          );
        }
        if (approvedWallet !== undefined && approvedWallet.approvalId === spend.forApproval) {
          await client.query(
            `UPDATE platform_grant_spends SET wallet_open_micros = $6, wallet_scope_id = $5
              WHERE account_id = $1 AND grant_id = $2 AND key = $3 AND for_approval = $4 AND kind = 'spend'
                AND wallet_open_micros IS NULL AND amount_micros = $6 AND currency = $7`,
            [tenant.accountId, spend.grantId, key, approvedWallet.approvalId, approvedWallet.subAccountId ?? tenant.accountId, toMicros, currency],
          );
        }
        await client.query('COMMIT');
        return { held: true, before };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async settleKey({ tenant, subAccountId = tenant.subAccountId, key, amountMicros, currency }) {
      const result = await migrator.query(
        `UPDATE platform_grant_spends s
            SET amount_micros = CASE WHEN wallet_final_micros IS NULL THEN $3 ELSE greatest(amount_micros, $3) END,
                wallet_final_micros = CASE WHEN wallet_open_micros IS NOT NULL AND EXISTS (
                  SELECT 1 FROM platform_grant_spends a WHERE a.account_id = s.account_id AND a.grant_id = s.grant_id
                    AND a.key = 'approval:' || s.for_approval::text AND a.approved_ceiling_micros IS NOT NULL AND a.currency = s.currency
                ) THEN coalesce(wallet_final_micros, $3) ELSE wallet_final_micros END
          WHERE account_id = $1 AND key = $2 AND kind = 'spend' AND (wallet_scope_id IS NULL OR (wallet_scope_id = $4 AND currency = $5))`,
        [tenant.accountId, key, amountMicros, subAccountId ?? tenant.accountId, currency ?? null],
      );
      return result.rowCount ?? 0;
    },
    async release({ tenant, grantId, key }) {
      await migrator.query(`DELETE FROM platform_grant_spends WHERE account_id = $1 AND grant_id = $2 AND key = $3 AND kind = 'spend'`, [tenant.accountId, grantId, key]);
    },
    async settle({ tenant, grantId, key, amountMicros }) {
      await migrator.query(`UPDATE platform_grant_spends SET amount_micros = $4 WHERE account_id = $1 AND grant_id = $2 AND key = $3 AND kind = 'spend'`, [tenant.accountId, grantId, key, amountMicros]);
    },
  };
}

export function createSendLimitSource(options: { migrator: Pool }): SendLimitSource {
  return {
    async on(tenant: TenantContext, grantId?: string) {
      const ids = [settingId(tenant.accountId, null, SEND_LIMIT), ...(tenant.subAccountId === null ? [] : [settingId(tenant.accountId, tenant.subAccountId, SEND_LIMIT)])];
      const { rows } = await options.migrator.query<{ value: unknown }>(
        `SELECT data->'value' AS value FROM platform_objects WHERE account_id = $1 AND kind = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL
         UNION ALL
         SELECT data->'sendLimit' AS value FROM platform_objects WHERE account_id = $1 AND kind = 'grant' AND id = $4::uuid AND deleted_at IS NULL`,
        [tenant.accountId, SETTING_KIND, ids, grantId !== undefined && UUID.test(grantId) ? grantId : null],
      );
      return rows.some((row) => row.value === 'on');
    },
  };
}

const SEND_LIMIT = 'send-limit';
