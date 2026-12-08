// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Skeleton } from '@mados/ui';
import { useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';

export interface ApprovalSelection {
  action: string | null;
  count: number;
  records: { id: string; kind: string; name: string }[];
}

export function SelectionView({ selection, fallbackAction, compact = false }: { selection: ApprovalSelection; fallbackAction: string; compact?: boolean }) {
  const { t, format } = useApp();
  const hidden = selection.count - selection.records.length;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="approval-selection">
      <span className="text-body-medium text-text" data-testid="approval-selection-action">
        {selection.action ?? fallbackAction}
      </span>
      {selection.records.length && compact ? (
        <p className="max-h-24 overflow-y-auto text-small text-text-secondary" data-testid="approval-selection-records">
          {format.list(selection.records.map((r) => r.name))}
        </p>
      ) : selection.records.length ? (
        <ul className="flex max-h-40 flex-wrap gap-1 overflow-y-auto" aria-label={t('approvals.records', { count: selection.count })} data-testid="approval-selection-records">
          {selection.records.map((r) => (
            <li key={r.id} className="rounded-sm bg-chip px-1.5 text-small text-text">
              {r.name}
            </li>
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? <span className="text-small text-text-muted">{t('approvals.more', { count: format.number(hidden) })}</span> : null}
    </div>
  );
}

export function SelectionOf({ id, fallbackAction, compact = false }: { id: string; fallbackAction: string; compact?: boolean }) {
  const found = useToolQuery('approvals.get', { id });
  if (found.data === undefined) return found.error ? null : <Skeleton className="h-4 w-40" />;
  const selection = found.data.selection ?? null;
  return selection ? <SelectionView selection={selection} fallbackAction={fallbackAction} compact={compact} /> : null;
}
