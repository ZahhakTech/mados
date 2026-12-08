// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback } from 'react';
import { useApi, type Api } from '../../api/api-context.tsx';
import type { ToolOutput } from '../../api/tools.generated.ts';
import { useApp } from '../../app-context.tsx';
import { useToast } from '../../shell/toasts.tsx';
import { useAct } from '../common.tsx';
import { DOCUMENT_READS } from './documents.tsx';

type List = ToolOutput<'payments.documents.list'>;
type Doc = ToolOutput<'payments.documents.clone'>;

const NARROWED = ['query', 'from', 'to', 'cursor', 'contactId', 'recordId'];

function showDraft(api: Api, copy: Doc): void {
  api.cache.update<List>('payments.documents.list', (list, input) => {
    if (NARROWED.some((k) => input[k] !== undefined) || list.documents.some((d) => d.id === copy.id)) return list;
    const status = input['status'];
    const counts = { ...list.counts, draft: (list.counts['draft'] ?? 0) + 1 };
    return status === undefined || status === 'draft' ? { ...list, documents: [copy, ...list.documents], counts } : { ...list, counts };
  });
}

export function useCopyDocument(): (id: string) => Promise<Doc | null> {
  const api = useApi();
  const act = useAct();
  const toast = useToast();
  const { t } = useApp();
  return useCallback(
    (id: string) => {
      toast({ message: t('money.docDetail.copying') });
      return act({
        tool: 'payments.documents.clone',
        input: { id },
        done: (out) => t('money.docDetail.copied', { title: out.title }),
        refresh: DOCUMENT_READS,
        apply: (copy) => showDraft(api, copy),
      });
    },
    [act, api, t, toast],
  );
}
