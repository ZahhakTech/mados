// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback, useMemo } from 'react';
import { useApi, useCachedToolRead } from '../api/api-context.tsx';
import type { ToolOutput } from '../api/tools.generated.ts';

export type ListedContact = ToolOutput<'contacts.list'>['contacts'][number];

export function useContactPage(ids: readonly string[]) {
  const asked = [...new Set(ids)].sort();
  const { call } = useApi();
  const read = useCallback(async (input: { ids: string[]; count: false }) => {
    const batch = 100;
    if (input.ids.length <= batch) return call('contacts.list', input);
    const contacts: ListedContact[] = [];
    for (let start = 0; start < input.ids.length; start += batch) {
      const page = await call('contacts.list', { ids: input.ids.slice(start, start + batch), count: false });
      for (const contact of page.contacts) contacts.push(contact);
    }
    return { contacts, count: contacts.length, cursor: null, broken: [] };
  }, [call]);
  const list = useCachedToolRead('contacts.list', asked.length ? { ids: asked, count: false } : null, read);
  const rows = useMemo(() => new Map((list.data?.contacts ?? []).map(c => [c.id, c])), [list.data]);
  return { rows, loading: list.loading };
}
