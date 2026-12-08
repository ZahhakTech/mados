// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Checkbox, Input, Label } from '@mados/ui';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { WEEKDAYS, type BusinessHours, type OpenWindow, type Weekday } from './types.ts';

export const REFRESH = ['calendars.list', 'calendars.get', 'calendars.slots.list', 'calendars.groups.list', 'calendars.resources.list'] as const;

export function pageUrl(link: string): string {
  return new URL(link, window.location.origin).toString();
}

export function officeHours(timeZone: string): BusinessHours {
  return { timeZone, weekly: WEEKDAYS.slice(0, 5).map((day) => ({ day, windows: [{ opens: '09:00', closes: '17:00' }] })), exceptions: [] };
}

export function WeeklyHours({ hours, onChange, idPrefix = 'day' }: { hours: BusinessHours; onChange: (next: BusinessHours) => void; idPrefix?: string }) {
  const { t } = useApp();
  const day = (d: Weekday) => hours.weekly.find((w) => w.day === d);
  const setDay = (d: Weekday, window: OpenWindow | null) =>
    onChange({ ...hours, weekly: WEEKDAYS.flatMap((x) => (x === d ? (window ? [{ day: d, windows: [window] }] : []) : hours.weekly.filter((w) => w.day === x))) });
  return (
    <div className="flex flex-col gap-1" role="group" aria-label={t('calendars.settings.weeklyHours')}>
      {WEEKDAYS.map((d) => {
        const w = day(d)?.windows[0];
        return (
          <div key={d} className="flex min-h-row flex-wrap items-center gap-2" data-testid={`hours-${d}`}>
            <Checkbox id={`${idPrefix}-${d}`} checked={w !== undefined} onCheckedChange={(on) => setDay(d, on === true ? { opens: '09:00', closes: '17:00' } : null)} />
            <Label htmlFor={`${idPrefix}-${d}`} className="w-24">
              {t(`calendars.day.${d}` as MessageKey)}
            </Label>
            {w ? (
              <>
                <Input type="time" className="w-36" aria-label={t('calendars.settings.opens', { day: t(`calendars.day.${d}` as MessageKey) })} value={w.opens} onChange={(e) => setDay(d, { ...w, opens: e.target.value })} />
                <span className="text-text-muted">{'–'}</span>
                <Input type="time" className="w-36" aria-label={t('calendars.settings.closes', { day: t(`calendars.day.${d}` as MessageKey) })} value={w.closes} onChange={(e) => setDay(d, { ...w, closes: e.target.value })} />
              </>
            ) : (
              <span className="text-body text-text-muted">{t('calendars.settings.closed')}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
