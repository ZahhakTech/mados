// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from '../cn.ts';
import { Icon } from './basics.tsx';
import { Button } from './button.tsx';

export interface MonthPickerProps {
  month: string;
  onMonthChange: (month: string) => void;
  value: string | null;
  onSelect: (date: string) => void;
  locale: string;
  today?: string;
  marked?: ReadonlySet<string>;
  isDisabled?: (date: string) => boolean;
  min?: string;
  max?: string;
  weekStart?: number;
  loading?: boolean;
  labels: { previous: string; next: string; grid?: string; marked?: string };
  className?: string;
}

const DAY_MS = 86_400_000;
const at = (date: string) => new Date(`${date}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const plusDays = (date: string, n: number) => iso(new Date(at(date).getTime() + n * DAY_MS));
const plusMonths = (month: string, n: number) => {
  const [y = 1970, m = 1] = month.split('-').map(Number);
  return iso(new Date(Date.UTC(y, m - 1 + n, 1))).slice(0, 7);
};
const daysIn = (month: string) => {
  const [y = 1970, m = 1] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const sameDayIn = (date: string, n: number) => {
  const month = plusMonths(date.slice(0, 7), n);
  return `${month}-${String(Math.min(Number(date.slice(8, 10)), daysIn(month))).padStart(2, '0')}`;
};

function localeWeekStart(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    return firstDay === undefined ? 1 : firstDay % 7;
  } catch {
    return 1;
  }
}

export function MonthPicker({ month, onMonthChange, value, onSelect, locale, today, marked, isDisabled, min, max, weekStart, loading = false, labels, className }: MonthPickerProps) {
  const first = weekStart ?? localeWeekStart(locale);
  const names = useMemo(() => {
    const title = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const short = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    const long = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
    const full = new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    const number = new Intl.DateTimeFormat(locale, { day: 'numeric', timeZone: 'UTC' });
    return { title, short, long, full, number };
  }, [locale]);

  const weeks = useMemo(() => {
    const start = `${month}-01`;
    const lead = (at(start).getUTCDay() - first + 7) % 7;
    const count = Math.ceil((lead + daysIn(month)) / 7);
    return Array.from({ length: count }, (_, w) => Array.from({ length: 7 }, (_, d) => plusDays(start, w * 7 + d - lead)));
  }, [month, first]);

  const blocked = (date: string) => (min !== undefined && date < min) || (max !== undefined && date > max) || (isDisabled?.(date) ?? false);
  const inMonth = (date: string) => date.startsWith(month);
  const home = value && inMonth(value) ? value : today && inMonth(today) ? today : `${month}-01`;
  const [focus, setFocus] = useState(home);
  const focusable = inMonth(focus) ? focus : home;
  const grid = useRef<HTMLDivElement>(null);
  const moved = useRef(false);

  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLButtonElement>(`[data-date="${focusable}"]`)?.focus();
  }, [focusable, month]);

  const go = (date: string) => {
    moved.current = true;
    setFocus(date);
    if (!inMonth(date)) onMonthChange(date.slice(0, 7));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const dir = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    const weekday = (at(focusable).getUTCDay() - first + 7) % 7;
    const keys: Record<string, () => string> = {
      ArrowLeft: () => plusDays(focusable, -dir),
      ArrowRight: () => plusDays(focusable, dir),
      ArrowUp: () => plusDays(focusable, -7),
      ArrowDown: () => plusDays(focusable, 7),
      Home: () => plusDays(focusable, -weekday),
      End: () => plusDays(focusable, 6 - weekday),
      PageUp: () => sameDayIn(focusable, event.shiftKey ? -12 : -1),
      PageDown: () => sameDayIn(focusable, event.shiftKey ? 12 : 1),
    };
    const next = keys[event.key];
    if (!next) return;
    event.preventDefault();
    go(next());
  };
  const turn = (by: number) => {
    const next = plusMonths(month, by);
    setFocus(sameDayIn(focusable, by));
    onMonthChange(next);
  };
  const before = min !== undefined && plusMonths(month, -1) < min.slice(0, 7);
  const after = max !== undefined && plusMonths(month, 1) > max.slice(0, 7);

  return (
    <div data-slot="month-picker" className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-heading text-text" aria-live="polite">
          {names.title.format(at(`${month}-01`))}
        </h2>
        <Button variant="ghost" size="icon-sm" aria-label={labels.previous} disabled={before} onClick={() => turn(-1)} data-testid="month-previous">
          <Icon icon={ChevronLeft} size="sm" className="rtl:-scale-x-100" />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={labels.next} disabled={after} onClick={() => turn(1)} data-testid="month-next">
          <Icon icon={ChevronRight} size="sm" className="rtl:-scale-x-100" />
        </Button>
      </div>
      <div ref={grid} role="grid" aria-label={labels.grid ?? names.title.format(at(`${month}-01`))} aria-busy={loading} onKeyDown={onKeyDown} className="flex flex-col gap-1">
        <div role="row" className="grid grid-cols-7">
          {(weeks[0] ?? []).map((date) => (
            <span key={date} role="columnheader" aria-label={names.long.format(at(date))} className="flex h-control items-center justify-center text-caption text-text-muted">
              {names.short.format(at(date))}
            </span>
          ))}
        </div>
        {weeks.map((week) => (
          <div key={week[0]} role="row" className="grid grid-cols-7 gap-y-1">
            {week.map((date) => {
              if (!inMonth(date)) return <span key={date} role="gridcell" aria-hidden className="h-control-lg" />;
              const off = blocked(date);
              const chosen = date === value;
              const isMarked = !loading && (marked?.has(date) ?? false);
              const isToday = date === today;
              return (
                <span key={date} role="gridcell" aria-selected={chosen} className="flex items-center justify-center">
                  <button
                    type="button"
                    tabIndex={date === focusable ? 0 : -1}
                    aria-disabled={off || undefined}
                    aria-current={isToday ? 'date' : undefined}
                    aria-label={`${names.full.format(at(date))}${isMarked && labels.marked ? `, ${labels.marked}` : ''}`}
                    onClick={() => {
                      setFocus(date);
                      if (!off) onSelect(date);
                    }}
                    onFocus={() => setFocus(date)}
                    data-date={date}
                    data-marked={isMarked || undefined}
                    data-testid="month-day"
                    className={cn(
                      'inline-flex size-control-lg items-center justify-center rounded-full tabular-nums transition-colors',
                      'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus',
                      chosen
                        ? 'bg-accent text-body-medium text-accent-text'
                        : off
                          ? 'cursor-not-allowed text-body text-text-muted'
                          : isMarked
                            ? 'bg-accent-soft text-body-medium text-text-accent hover:bg-accent-border'
                            : 'text-body text-text hover:bg-hover',
                      isToday && !chosen && 'ring-1 ring-border-strong ring-inset',
                    )}
                  >
                    {names.number.format(at(date))}
                  </button>
                </span>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
