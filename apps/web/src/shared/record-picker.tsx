// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Combobox, type ComboboxOption } from '@mados/ui';
import { useEffect, useMemo, useState } from 'react';
import { useNamedToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import { EMPTY_FILTER } from '../records/list/filter-builder.tsx';
import { buildFilter } from '../records/list/record-list.tsx';
import type { RecordKindConfig, RecordRow } from '../records/types.ts';

export interface RecordPickerProps {
  kind: RecordKindConfig;
  value: string | null;
  onChange: (recordId: string | null, row: RecordRow | null) => void;
  label: string;
  valueLabel?: string;
  hint?: (row: RecordRow) => string | undefined;
  clearable?: boolean;
  disabled?: boolean;
  id?: string;
  placeholder?: string;
}

const PAGE = 20;

export function RecordPicker({ kind, value, onChange, label, valueLabel, hint, clearable = false, disabled, id, placeholder }: RecordPickerProps) {
  const { t } = useApp();
  const [opened, setOpened] = useState(false);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 200);
    return () => clearTimeout(timer);
  }, [query]);
  const filter = buildFilter(kind, EMPTY_FILTER, debounced);
  const found = useNamedToolQuery<Record<string, unknown>>(kind.tools.list, opened ? { ...kind.scope, limit: PAGE, ...(filter ? { filter } : {}) } : null);
  const rows = useMemo(() => {
    const list = found.data?.[kind.rowsKey];
    return Array.isArray(list) ? (list as RecordRow[]) : [];
  }, [found.data, kind.rowsKey]);
  const options = useMemo<ComboboxOption[]>(
    () =>
      rows.map((row) => {
        const extra = hint?.(row);
        return { id: row.id, label: kind.name(row) || t('shared.record.unnamed'), ...(extra ? { hint: extra } : {}) };
      }),
    [rows, kind, hint, t],
  );
  const listed = options.find((o) => o.id === value)?.label;
  const own = useNamedToolQuery<RecordRow>(kind.tools.get, value !== null && listed === undefined && valueLabel === undefined ? { id: value } : null);
  const ownName = own.data ? kind.name(own.data) || t('shared.record.unnamed') : undefined;
  const chosen = listed ?? valueLabel ?? ownName;
  return (
    <Combobox
      {...(id ? { id } : {})}
      options={options}
      onOpen={() => setOpened(true)}
      value={value}
      onValueChange={(next) => onChange(next, rows.find((r) => r.id === next) ?? null)}
      onQueryChange={setQuery}
      loading={found.loading || query !== debounced}
      {...(chosen ? { valueLabel: chosen } : {})}
      {...(disabled !== undefined ? { disabled } : {})}
      text={{
        label,
        placeholder: placeholder ?? t('shared.record.placeholder', { kind: t(kind.words.many) }),
        search: t('shared.record.search'),
        empty: t('shared.record.empty'),
        loading: t('shared.loading'),
        ...(clearable ? { clear: t('shared.record.clear') } : {}),
      }}
    />
  );
}
