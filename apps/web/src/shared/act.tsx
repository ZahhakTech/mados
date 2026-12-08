// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback, useMemo, useRef } from 'react';
import { useApi } from '../api/api-context.tsx';
import type { ToolInput, ToolName, ToolOutput } from '../api/tools.generated.ts';
import { ToolCallError, newOperationId } from '../api/tools.ts';
import { useApp } from '../app-context.tsx';
import { undoEntry } from '../records/undo.ts';
import { useToast, type ToastMessage } from '../shell/toasts.tsx';

export const errorOf = (caught: unknown): ToolCallError => (caught instanceof ToolCallError ? caught : new ToolCallError({ code: 'internal', message: caught instanceof Error ? caught.message : String(caught) }));

export interface Intent {
  operationFor(input: unknown): string;
  after(error?: ToolCallError): void;
  pending(): { id: string; input: unknown } | null;
  forget(): void;
}

const MAY_HAVE_GONE: ReadonlySet<ToolCallError['code']> = new Set(['network', 'internal', 'operation_in_progress', 'approval_required']);

export function useIntent(resumed: { id: string; input: unknown } | null = null): Intent {
  const held = useRef<{ input: string; id: string } | null>(resumed === null ? null : { input: JSON.stringify(resumed.input), id: resumed.id });
  return useMemo(
    () => ({
      operationFor(input) {
        const snapshot = JSON.stringify(input);
        if (held.current?.input !== snapshot) held.current = { input: snapshot, id: newOperationId() };
        return held.current.id;
      },
      after(error) {
        if (error === undefined || !MAY_HAVE_GONE.has(error.code)) held.current = null;
      },
      pending() {
        const now = held.current;
        return now === null ? null : { id: now.id, input: JSON.parse(now.input) as unknown };
      },
      forget() {
        held.current = null;
      },
    }),
    [],
  );
}

export interface ActOptions<N extends ToolName> {
  tool: N;
  input: ToolInput<N>;
  done: (result: ToolOutput<N>) => string;
  onDone?: (notice: ToastMessage) => void;
  refresh: readonly string[];
  onError?: (error: ToolCallError) => boolean;
  undoable?: boolean;
  apply?: (result: ToolOutput<N>) => void;
  intent?: Intent;
}

export function useAct() {
  const { t } = useApp();
  const api = useApi();
  const toast = useToast();
  return useCallback(
    async <N extends ToolName>(options: ActOptions<N>): Promise<ToolOutput<N> | null> => {
      try {
        const { data, entryId } = await api.change(options.tool, options.input, options.intent ? { operationId: options.intent.operationFor(options.input) } : {});
        options.intent?.after();
        options.apply?.(data);
        api.cache.invalidate(...options.refresh);
        const confirm = options.onDone ?? toast;
        confirm({
          message: options.done(data),
          ...(entryId && options.undoable !== false
            ? {
                actionLabel: t('records.undo'),
                onAction: () =>
                  void undoEntry(api, entryId).then(
                    (result) => {
                      api.cache.invalidate(...options.refresh);
                      toast({ message: result.conflicts.length ? t('records.undoConflict', { reason: result.conflicts.map((c) => c.reason).join(' ') }) : t('records.undone') });
                    },
                    (caught: unknown) => toast({ message: errorOf(caught).message, tone: 'danger' }),
                  ),
              }
            : {}),
        });
        return data;
      } catch (caught) {
        const error = errorOf(caught);
        options.intent?.after(error);
        if (!options.onError?.(error)) toast({ message: error.message, tone: 'danger' });
        return null;
      }
    },
    [api, t, toast],
  );
}
