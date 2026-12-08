// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Combobox, type ComboboxOption } from '@mados/ui';
import { useMemo } from 'react';
import { timeZoneNames } from '@mados/shared/local-time';
import { useApp } from '../app-context.tsx';

export function zoneCity(zone: string): string {
  return (zone.split('/').at(-1) ?? zone).replace(/_/g, ' ');
}

export function zoneOptions(current?: string | null): ComboboxOption[] {
  return timeZoneNames(current).map((zone) => {
    const spaced = zone.replace(/_/g, ' ');
    return { id: zone, label: zoneCity(zone), ...(spaced === zoneCity(zone) ? {} : { hint: spaced }), keywords: [zone, spaced] };
  });
}

export function ZonePicker({ id, value, onChange, label, testId, disabled, className }: { id: string; value: string; onChange: (zone: string) => void; label: string; testId?: string; disabled?: boolean; className?: string }) {
  const { t } = useApp();
  const options = useMemo(() => zoneOptions(value), [value]);
  return (
    <div className={className}>
      <Combobox
        id={id}
        className="w-full"
        {...(testId ? { testId } : {})}
        options={options}
        value={value || null}
        valueLabel={value ? zoneCity(value) : ''}
        onValueChange={(zone) => (zone ? onChange(zone) : undefined)}
        disabled={disabled === true}
        text={{ label, placeholder: t('shared.zone.placeholder'), search: t('shared.zone.search'), empty: t('shared.zone.empty') }}
      />
    </div>
  );
}
