// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Combobox, FieldRow, type ComboboxOption } from '@mados/ui';
import { useMemo } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import type { NumberType } from './regulatory-bundle.tsx';

export interface PlaceChoice {
  by: 'areaCode' | 'locality';
  value: string;
}

export const placeInput = (place: PlaceChoice | null): { areaCode?: string; locality?: string } =>
  place === null ? {} : place.by === 'areaCode' ? { areaCode: place.value } : { locality: place.value };

export function PlaceField({ id, country, type, value, onChange, testId }: { id: string; country: string; type?: NumberType; value: PlaceChoice | null; onChange: (place: PlaceChoice | null) => void; testId?: string }) {
  const { t } = useApp();
  const read = useToolQuery('phone-numbers.places', { country, ...(type === undefined ? {} : { type }) });
  const by = read.data?.searchBy ?? null;
  const options = useMemo<ComboboxOption[]>(
    () =>
      (read.data?.places ?? []).map((p) =>
        by === 'areaCode' ? { id: p.value, label: t('messaging.numbers.place.areaCodeName', { code: p.value, name: p.name }), keywords: [p.value, p.name] } : { id: p.value, label: p.name, keywords: [p.value] },
      ),
    [read.data, by, t],
  );
  if (by === null || options.length === 0) return null;
  const words =
    by === 'areaCode' && type === 'toll-free'
      ? { label: t('messaging.numbers.place.prefix'), any: t('messaging.numbers.place.anyPrefix'), search: t('messaging.numbers.place.searchPrefix'), none: t('messaging.numbers.place.noPrefix') }
      : by === 'areaCode'
      ? { label: t('messaging.numbers.areaCode'), any: t('messaging.numbers.place.anyAreaCode'), search: t('messaging.numbers.place.searchAreaCode'), none: t('messaging.numbers.place.noAreaCode') }
      : { label: t('messaging.numbers.place.town'), any: t('messaging.numbers.place.anyTown'), search: t('messaging.numbers.place.searchTown'), none: t('messaging.numbers.place.noTown') };
  return (
    <FieldRow label={words.label} htmlFor={id}>
      <Combobox
        id={id}
        {...(testId ? { testId } : {})}
        className="w-full"
        options={options}
        value={value?.by === by ? value.value : null}
        onValueChange={(picked) => onChange(picked === null ? null : { by, value: picked })}
        text={{ label: words.label, placeholder: words.any, search: words.search, empty: words.none, clear: words.any }}
      />
    </FieldRow>
  );
}
