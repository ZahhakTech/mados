// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Input, Skeleton } from '@mados/ui';
import { parse } from 'csv-parse/browser/esm/sync';
import { useMemo, useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import type { ToolCallError } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import { saveBlob, useAct } from '../../money/common.tsx';
import { Refusal } from '../common.tsx';

export function TableEditor({ tableId, onDone }: { tableId: string; onDone: () => void }) {
  const { t } = useApp();
  const act = useAct();
  const exported = useToolQuery('knowledge-bases.tables.export', { id: tableId });
  const grid = useMemo(() => {
    if (!exported.data) return null;
    const parsed: string[][] = parse(exported.data.csv, { relax_column_count: true, bom: true });
    return parsed;
  }, [exported.data]);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [error, setError] = useState<ToolCallError | null>(null);
  const [busy, setBusy] = useState(false);
  if (!grid || !exported.data) return exported.error ? <Refusal error={exported.error} /> : <Skeleton className="h-row w-full" />;
  const [columns = [], ...rows] = grid;
  const cellKey = (row: number, column: string) => `${row}\u0000${column}`;
  const changed = Object.entries(edits).flatMap(([key, value]) => {
    const [row, column] = key.split('\u0000');
    return row !== undefined && column !== undefined && rows[Number(row)]?.[columns.indexOf(column)] !== value ? [{ row: Number(row), column, value }] : [];
  });
  const save = async () => {
    setBusy(true);
    setError(null);
    const done = await act({
      tool: 'knowledge-bases.tables.update',
      input: { id: tableId, cells: changed },
      done: () => t('ai.kb.table.saved'),
      refresh: ['knowledge-bases.tables.export', 'knowledge-bases.get'],
      onError: (refused) => {
        setError(refused);
        return true;
      },
    });
    setBusy(false);
    if (done) {
      setEdits({});
      onDone();
    }
  };
  const data = exported.data;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <Refusal error={error} />
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
        <table className="border-separate border-spacing-0 text-body">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c} className="sticky top-0 border-b border-border bg-surface-subtle px-2 py-1.5 text-start text-small-medium text-text-secondary">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {columns.map((c, i) => (
                  <td key={c} className="border-b border-border p-0.5">
                    <Input className="w-40" aria-label={t('ai.kb.table.cell', { row: r + 1, column: c })} value={edits[cellKey(r, c)] ?? row[i] ?? ''} onChange={(e) => setEdits({ ...edits, [cellKey(r, c)]: e.target.value })} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" className="me-auto" onClick={() => saveBlob(new Blob([data.csv], { type: 'text/csv' }), data.fileName)}>
          {t('ai.kb.table.download')}
        </Button>
        <Button variant="ghost" onClick={() => setEdits({})} disabled={changed.length === 0 || busy}>
          {t('ai.discard')}
        </Button>
        <Button variant="primary" onClick={() => void save()} disabled={changed.length === 0 || busy} data-testid="table-save">
          {t('ai.save')}
        </Button>
      </div>
    </div>
  );
}
