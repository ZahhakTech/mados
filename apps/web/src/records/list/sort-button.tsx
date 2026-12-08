// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, cn, Icon, Popover, PopoverContent, PopoverTrigger, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mados/ui';
import { ArrowDownWideNarrow, ArrowUpDown, ArrowUpNarrowWide } from 'lucide-react';
import { useApp } from '../../app-context.tsx';
import type { Sort } from '../types.ts';
import { pillClass } from './filter-builder.tsx';

export interface SortOption {
  key: string;
  label: string;
}

export function SortButton({ options, sort, onChange }: { options: readonly SortOption[]; sort: readonly Sort[]; onChange: (sort: Sort[]) => void }) {
  const { t } = useApp();
  const current = sort[0];
  const option = current ? options.find((o) => o.key === current.field) : undefined;
  const direction = current?.direction ?? 'asc';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" className={pillClass(option !== undefined)} data-testid="sort-button">
          <Icon icon={option ? (direction === 'asc' ? ArrowUpNarrowWide : ArrowDownWideNarrow) : ArrowUpDown} size="sm" />
          {option ? t('records.sort.by', { field: option.label }) : t('records.sort.button')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-72 flex-col gap-3" aria-label={t('records.sort.title')}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-body-medium text-text">{t('records.sort.title')}</p>
          <Button variant="ghost" size="sm" disabled={!current} onClick={() => onChange([])}>
            {t('records.sort.clear')}
          </Button>
        </div>
        <Select value={option?.key ?? ''} onValueChange={(key) => onChange([{ field: key, direction }])}>
          <SelectTrigger className="w-full" aria-label={t('records.sort.field')}>
            <SelectValue placeholder={t('records.sort.pick')} />
          </SelectTrigger>
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o.key} value={o.key}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="grid grid-cols-2 gap-1 rounded-md border border-border p-0.5" role="group" aria-label={t('records.sort.direction')}>
          {(['asc', 'desc'] as const).map((d) => (
            <Button
              key={d}
              size="sm"
              variant="ghost"
              aria-pressed={current !== undefined && direction === d}
              disabled={!current}
              className={cn(current !== undefined && direction === d && 'bg-accent-soft text-text-accent hover:bg-accent-soft hover:text-text-accent')}
              onClick={() => current && onChange([{ field: current.field, direction: d }])}
            >
              <Icon icon={d === 'asc' ? ArrowUpNarrowWide : ArrowDownWideNarrow} size="sm" />
              {d === 'asc' ? t('records.sort.asc') : t('records.sort.desc')}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
