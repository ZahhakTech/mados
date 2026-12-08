// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useMemo } from 'react';
import { menuLinks, moduleTools } from '../menu.ts';
import { ReadCache, useToolQuery, type Query } from './api-context.tsx';
import type { ToolOutput } from './tools.generated.ts';

export type Boot = ToolOutput<'session.boot'>;

const SHELL_TOOLS: readonly string[] = [...new Set<string>([...Object.values(moduleTools), ...menuLinks.map((link) => link.tool), 'menu.pins.set', 'menu.layouts.update', 'wallet.get', 'calls.list', 'clients.list'])];
export function bootTools(): readonly string[] {
  return SHELL_TOOLS;
}

const BOOT_INPUT = { tools: [...SHELL_TOOLS] };

export function useBoot(recheck = false): Query<Boot> {
  return useToolQuery('session.boot', BOOT_INPUT, recheck);
}

export function useBootSession(recheck = false): { data: Boot['session'] | undefined; error: Query<Boot>['error']; refresh: () => Promise<void> } {
  const boot = useBoot(recheck);
  return { data: boot.data?.session, error: boot.error, refresh: boot.refresh };
}

export function useAllowed(tools: readonly string[] | null): { allowed: ReadonlySet<string> | undefined; failed: boolean } {
  const asked = bootTools();
  const id = tools === null ? null : JSON.stringify([...new Set(tools)]);
  const wanted = useMemo(() => (id === null ? null : (JSON.parse(id) as string[])), [id]);
  const covered = wanted === null || wanted.every((tool) => asked.includes(tool));
  const boot = useBoot();
  const own = useToolQuery('session.get', covered || wanted === null ? null : { tools: wanted });
  const answer = covered ? boot : own;
  const may = answer.data?.may;
  const failed = answer.error !== null && answer.data === undefined;
  const key = useMemo(() => {
    if (!may || wanted === null) return undefined;
    const callable = new Set(may);
    return wanted.filter((tool) => callable.has(tool)).join('\n');
  }, [may, wanted]);
  const allowed = useMemo(() => (key === undefined ? undefined : new Set(key === '' ? [] : key.split('\n'))), [key]);
  return { allowed, failed };
}

export function keepSession(cache: ReadCache, fresh: ToolOutput<'session.get'>): void {
  cache.set(ReadCache.key('session.get', {}), fresh);
  const { principal, user, account, brand, subAccountId, country, currency, subAccounts, grant } = fresh;
  cache.update<Boot>('session.boot', (boot) => ({ ...boot, session: { principal, user, account, brand, subAccountId, country, currency, subAccounts, grant } }));
}
