// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { GrantLookup } from '@mados/identity';
import type { AgentGrant, Source } from '@mados/roles';
import { newId, type TenantContext } from '@mados/shared';

export interface HarnessGrant {
  id: string;
  accountId: string;
  brandId: string;
  sponsorId: string;
  clientId: string;
  subAccountId: string | null;
  tools: 'all' | readonly string[];
  expiresAt: Date | null;
  revoked: boolean;
  spendingLeftMicros: number | null;
}

export type GrantInput = Omit<HarnessGrant, 'id' | 'clientId' | 'expiresAt' | 'revoked' | 'spendingLeftMicros' | 'tools'> &
  Partial<Pick<HarnessGrant, 'clientId' | 'expiresAt' | 'revoked' | 'spendingLeftMicros' | 'tools'>>;

export interface GrantStore {
  readonly lookup: GrantLookup;
  readonly source: Source<AgentGrant>;
  add(input: GrantInput): HarnessGrant;
  update(id: string, patch: Partial<Pick<HarnessGrant, 'tools' | 'expiresAt' | 'revoked' | 'spendingLeftMicros'>>): HarnessGrant;
  all(): HarnessGrant[];
}

export function createGrantStore(options: { onRevoked?: (grant: HarnessGrant) => void } = {}): GrantStore {
  const grants = new Map<string, HarnessGrant>();
  return {
    lookup: {
      find(query) {
        const found = [...grants.values()].find(
          (g) => g.accountId === query.accountId && g.brandId === query.brandId && g.sponsorId === query.userId && g.clientId === query.clientId,
        );
        return Promise.resolve(found ? { id: found.id, subAccountId: found.subAccountId } : null);
      },
    },
    source: {
      find(tenant: TenantContext) {
        const g = grants.get(tenant.principal.id);
        if (!g || g.accountId !== tenant.accountId) return Promise.resolve(null);
        return Promise.resolve({
          id: g.id,
          sponsorId: g.sponsorId,
          subAccounts: g.subAccountId === null ? 'all' : [g.subAccountId],
          tools: g.tools,
          expiresAt: g.expiresAt,
          revoked: g.revoked,
          spendingLeftMicros: g.spendingLeftMicros,
        });
      },
    },
    add(input) {
      const id = `grant-${newId()}`;
      const grant: HarnessGrant = {
        tools: 'all',
        expiresAt: null,
        revoked: false,
        spendingLeftMicros: null,
        clientId: `https://assistant.example/${id}/client-metadata.json`,
        ...input,
        id,
      };
      grants.set(id, grant);
      return grant;
    },
    update(id, patch) {
      const grant = grants.get(id);
      if (!grant) throw new Error(`no Grant ${id}`);
      const next = { ...grant, ...patch };
      grants.set(id, next);
      if (next.revoked && !grant.revoked) options.onRevoked?.(next);
      return next;
    },
    all: () => [...grants.values()],
  };
}
