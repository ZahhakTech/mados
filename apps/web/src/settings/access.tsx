// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Notice } from '@mados/ui';
import { useCallback, useEffect, useState } from 'react';
import { ReadCache, useApi } from '../api/api-context.tsx';
import type { ToolInput, ToolName, ToolOutput } from '../api/tools.generated.ts';
import { ToolCallError } from '../api/tools.ts';
import { useApp } from '../app-context.tsx';
import { undoEntry } from '../records/undo.ts';
import type { Intent } from '../shared/act.tsx';
import { plainOf } from '../shared/provider-text.tsx';
import { useToast } from '../shell/toasts.tsx';

export { SectionHeader } from './section.tsx';

const REFUSED = ReadCache.key('settings.refused', {});

export function useSettingsAccess(): { refused: string | null; refuse: (message: string) => void } {
  const api = useApi();
  const [, rerender] = useState(0);
  useEffect(() => api.cache.subscribe(REFUSED, () => rerender((n) => n + 1)), [api.cache]);
  const refuse = useCallback((message: string) => api.cache.set(REFUSED, message), [api.cache]);
  return { refused: api.cache.get<string>(REFUSED)?.data ?? null, refuse };
}

export function ReadOnlyNotice() {
  const { t } = useApp();
  const { refused } = useSettingsAccess();
  if (refused === null) return null;
  return <Notice tone="warning" data-testid="settings-read-only" title={t('settings.readOnly.title')} description={refused} />;
}

export type ChangeResult<T> = { ok: true; value: T; entryId: string | null } | { ok: false; error: ToolCallError };

export interface ChangeOptions<N extends ToolName> {
  tool: N;
  input: ToolInput<N>;
  done: (result: ToolOutput<N>) => string;
  refresh: readonly string[];
  manage?: boolean;
  apply?: (result: ToolOutput<N>) => void;
  onError?: (error: ToolCallError) => boolean;
  undoable?: boolean;
  intent?: Intent;
}

export function asToolError(error: unknown): ToolCallError {
  return error instanceof ToolCallError ? error : new ToolCallError({ code: 'internal', message: String(error) });
}

export function useSettingsChange() {
  const { t } = useApp();
  const api = useApi();
  const toast = useToast();
  const { refuse } = useSettingsAccess();

  const undo = useCallback(
    async (entryIds: readonly string[], refresh: readonly string[]) => {
      try {
        const conflicts: string[] = [];
        for (const entryId of entryIds) for (const item of (await undoEntry(api, entryId)).conflicts.map((c) => c.reason)) conflicts.push(item);
        api.cache.invalidate(...refresh);
        toast({ message: conflicts.length ? t('records.undoConflict', { reason: conflicts.join(' ') }) : t('records.undone') });
      } catch (error) {
        toast({ message: asToolError(error).message, tone: 'danger' });
      }
    },
    [api, t, toast],
  );

  const change = useCallback(
    async <N extends ToolName>(options: ChangeOptions<N>): Promise<ChangeResult<ToolOutput<N>>> => {
      try {
        const { data: value, entryId } = await api.change(options.tool, options.input, options.intent ? { operationId: options.intent.operationFor(options.input) } : {});
        options.intent?.after();
        options.apply?.(value);
        api.cache.invalidate(...options.refresh);
        if (entryId === null || options.undoable === false) toast({ message: options.done(value) });
        else toast({ message: options.done(value), actionLabel: t('records.undo'), onAction: () => void undo([entryId], options.refresh) });
        return { ok: true, value, entryId };
      } catch (caught) {
        const error = asToolError(caught);
        options.intent?.after(error);
        if (error.code === 'forbidden' && options.manage !== false) refuse(error.message);
        if (!options.onError?.(error)) toast({ message: plainOf(error.message), tone: 'danger' });
        return { ok: false, error };
      }
    },
    [api, refuse, t, toast, undo],
  );

  return { change, undo };
}

export function ReadNotice({ title, error, className }: { title: string; error: ToolCallError; className?: string }) {
  if (error.code === 'forbidden') return <Notice tone="info" title={error.message} {...(className ? { className } : {})} data-testid="read-no-access" />;
  return <Notice tone="danger" title={title} description={error.message} {...(className ? { className } : {})} />;
}

export function ReadError({ error, onRetry }: { error: ToolCallError; onRetry: () => void }) {
  const { t } = useApp();
  if (error.code === 'forbidden') return <Notice tone="info" title={error.message} data-testid="read-no-access" />;
  return (
    <Notice
      tone="danger"
      title={t('settings.readError')}
      description={error.message}
      action={
        <Button size="sm" onClick={onRetry}>
          {t('records.retry')}
        </Button>
      }
    />
  );
}
