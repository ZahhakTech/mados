// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ImportJob, LiveAgent, MemberAccess, OperatorAccess, Source } from '@mados/roles';
import { newId, type TenantContext } from '@mados/shared';

export interface HarnessOperatorAccess {
  id: string;
  accountId: string;
  subAccountIds: readonly string[];
  mode: 'read' | 'change';
  expiresAt: Date;
  revoked: boolean;
  permissionVersion: number;
}

export interface HarnessLiveAgent {
  id: string;
  accountId: string;
  subAccountId: string;
  tools: readonly string[];
  permissionVersion: number;
}

export interface HarnessImport {
  id: string;
  accountId: string;
  subAccountId: string;
  running: boolean;
  permissionVersion: number;
}

export interface HarnessMember {
  id: string;
  accountId: string;
  subAccountId: string;
  active: boolean;
  subject: string;
  permissionVersion: number;
}

type Input<T extends { id: string; permissionVersion: number }> = Omit<T, 'id' | 'permissionVersion'> & Partial<Pick<T, 'id' | 'permissionVersion'>>;
type Patch<T> = Partial<Omit<T, 'id' | 'accountId'>>;

interface Store<T extends { id: string; accountId: string; permissionVersion: number }, S> {
  source: Source<S>;
  add(input: Input<T>): T;
  update(id: string, patch: Patch<T>): T;
  get(id: string): T;
  all(): T[];
}

function store<T extends { id: string; accountId: string; permissionVersion: number }, S>(prefix: string, view: (item: T) => S): Store<T, S> {
  const items = new Map<string, T>();
  const get = (id: string): T => {
    const found = items.get(id);
    if (!found) throw new Error(`no ${prefix} ${id}`);
    return found;
  };
  return {
    source: {
      find(tenant: TenantContext) {
        const found = items.get(tenant.principal.id);
        return Promise.resolve(found && found.accountId === tenant.accountId ? view(found) : null);
      },
    },
    add(input) {
      const item = { permissionVersion: 1, ...input, id: input.id ?? `${prefix}-${newId()}` } as T;
      items.set(item.id, item);
      return item;
    },
    update(id, patch) {
      const item = get(id);
      const next = { ...item, ...patch, permissionVersion: item.permissionVersion + 1 } as T;
      items.set(id, next);
      return next;
    },
    get,
    all: () => [...items.values()],
  };
}

export interface PrincipalStores {
  operators: Store<HarnessOperatorAccess, OperatorAccess>;
  liveAgents: Store<HarnessLiveAgent, LiveAgent>;
  imports: Store<HarnessImport, ImportJob>;
  members: Store<HarnessMember, MemberAccess>;
}

export function createPrincipalStores(): PrincipalStores {
  return {
    operators: store<HarnessOperatorAccess, OperatorAccess>('operator', (a) => ({
      subAccountIds: a.subAccountIds,
      mode: a.mode,
      expiresAt: a.expiresAt,
      revoked: a.revoked,
      permissionVersion: a.permissionVersion,
    })),
    liveAgents: store<HarnessLiveAgent, LiveAgent>('live-agent', (a) => ({ id: a.id, subAccountId: a.subAccountId, tools: a.tools, permissionVersion: a.permissionVersion })),
    imports: store<HarnessImport, ImportJob>('import', (j) => ({ subAccountId: j.subAccountId, running: j.running, permissionVersion: j.permissionVersion })),
    members: store<HarnessMember, MemberAccess>('member', (m) => ({ subAccountId: m.subAccountId, active: m.active, permissionVersion: m.permissionVersion })),
  };
}
