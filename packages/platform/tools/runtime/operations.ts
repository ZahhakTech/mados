// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';
import type { OutsideAgain, OutsideNever } from '../src/define-tool.ts';
import { modelCall } from '../src/input-rules.ts';
import type { TenantContext } from '../src/shared-shapes.ts';
import { canonicalJson, sameValue } from '@mados/shared';

export const DERIVED_OPERATION_TTL_MS = 10 * 60 * 1000;
export const OPERATION_TTL_MS = 24 * 60 * 60 * 1000;
export const OUTSIDE_LIMIT_SECONDS = 120;
export const OPERATION_LEASE_MARGIN_MS = 30_000;

const CALLER_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export function isValidOperationId(id: string): boolean {
  return CALLER_ID.test(id);
}

export interface OperationKey {
  accountId: string;
  subAccountId: string | null;
  principalKind: string;
  principalId: string;
  operationId: string;
}

export interface OperationRecord {
  tool: string;
  inputHash: string;
  state: 'running' | 'done';
  result?: unknown;
  entryId?: string;
  createdAt: number;
  expiresAt: number;
  leaseUntil?: number;
  again?: OutsideAgain;
  never?: string;
}

export type OperationClaim = Omit<OperationRecord, 'state' | 'result' | 'entryId' | 'leaseUntil' | 'again' | 'never'> & { holder?: string };

export type ClaimResult = { status: 'claimed'; tookOver?: true } | { status: 'existing'; record: OperationRecord };

export function takesOver(existing: OperationRecord, claim: Pick<OperationRecord, 'tool' | 'inputHash'>, now: number): boolean {
  return (
    existing.state === 'running' &&
    existing.leaseUntil !== undefined &&
    existing.leaseUntil <= now &&
    existing.again !== undefined &&
    existing.tool === claim.tool &&
    existing.inputHash === claim.inputHash
  );
}

export interface OperationStore {
  claim(key: OperationKey, record: OperationClaim, tx?: ClientBase): Promise<ClaimResult>;
  complete(key: OperationKey, result: unknown, tx?: ClientBase, entryId?: string, holder?: string): Promise<void>;
  release(key: OperationKey, tx?: ClientBase): Promise<void>;
  abandon?(key: OperationKey, tx?: ClientBase, holder?: string): Promise<void>;
  lease?(key: OperationKey, holder: string, lease: { until: number; again: OutsideAgain | OutsideNever | null }, tx?: ClientBase): Promise<boolean>;
  hold?(key: OperationKey, holder: string, tx?: ClientBase): Promise<boolean>;
  find?(key: OperationKey, now: number, tx?: ClientBase): Promise<OperationRecord | null>;
}

export function operationKey(tenant: TenantContext, operationId: string): OperationKey {
  return {
    accountId: tenant.accountId,
    subAccountId: tenant.subAccountId,
    principalKind: tenant.principal.kind,
    principalId: tenant.principal.id,
    operationId,
  };
}

export { canonicalJson, sameValue };

export function hashInput(tool: string, input: unknown): string {
  return sha256(`${tool}\n${canonicalJson(input)}`);
}

export function derivesOperationId(surface: string, principalKind: string): boolean {
  return modelCall(surface, principalKind);
}

export function deriveOperationId(tenant: TenantContext, tool: string, input: unknown): string {
  const { principal } = tenant;
  const seed = [
    tenant.accountId,
    tenant.subAccountId ?? '',
    principal.kind,
    principal.id,
    principal.onBehalfOf ?? '',
    tool,
    canonicalJson(input),
  ].join('\n');
  return `derived:${sha256(seed).slice(0, 32)}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function createMemoryOperationStore(): OperationStore & { size(): number } {
  const records = new Map<string, OperationRecord>();
  const holders = new Map<string, string | undefined>();
  const id = (key: OperationKey) =>
    canonicalJson([key.accountId, key.subAccountId, key.principalKind, key.principalId, key.operationId]);
  const heldBy = (key: OperationKey, holder: string | undefined): OperationRecord | undefined => {
    const existing = records.get(id(key));
    return existing?.state === 'running' && (holder === undefined || holders.get(id(key)) === holder) ? existing : undefined;
  };
  return {
    claim(key, record) {
      const existing = records.get(id(key));
      const tookOver = existing !== undefined && takesOver(existing, record, record.createdAt);
      if (existing && existing.expiresAt > record.createdAt && !tookOver) {
        return Promise.resolve({ status: 'existing', record: existing });
      }
      records.set(id(key), { tool: record.tool, inputHash: record.inputHash, createdAt: record.createdAt, expiresAt: record.expiresAt, state: 'running' });
      holders.set(id(key), record.holder);
      return Promise.resolve(tookOver ? { status: 'claimed', tookOver: true } : { status: 'claimed' });
    },
    complete(key, result, _tx, entryId, holder) {
      const existing = records.get(id(key));
      if (holder !== undefined && heldBy(key, holder) === undefined) return Promise.reject(new Error('an operation was completed without its claim'));
      if (existing) {
        records.set(id(key), { tool: existing.tool, inputHash: existing.inputHash, createdAt: existing.createdAt, expiresAt: existing.expiresAt, state: 'done', result, ...(entryId === undefined ? {} : { entryId }) });
        holders.delete(id(key));
      }
      return Promise.resolve();
    },
    release(key) {
      records.delete(id(key));
      holders.delete(id(key));
      return Promise.resolve();
    },
    abandon(key, _tx, holder) {
      if (heldBy(key, holder)) {
        records.delete(id(key));
        holders.delete(id(key));
      }
      return Promise.resolve();
    },
    lease(key, holder, lease) {
      const existing = heldBy(key, holder);
      if (!existing) return Promise.resolve(false);
      const leased: OperationRecord = { tool: existing.tool, inputHash: existing.inputHash, createdAt: existing.createdAt, expiresAt: existing.expiresAt, state: 'running', leaseUntil: lease.until };
      if (typeof lease.again === 'string') leased.again = lease.again;
      else if (lease.again !== null) leased.never = lease.again.never;
      records.set(id(key), leased);
      return Promise.resolve(true);
    },
    hold(key, holder) {
      return Promise.resolve(heldBy(key, holder) !== undefined);
    },
    find(key, now) {
      const existing = records.get(id(key));
      return Promise.resolve(existing && existing.expiresAt > now ? existing : null);
    },
    size: () => records.size,
  };
}
