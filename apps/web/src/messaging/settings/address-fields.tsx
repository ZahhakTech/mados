// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { FieldRow, Input, Textarea } from '@mados/ui';
import { examplePhone } from '@mados/shared/phone';
import { useBootSession } from '../../api/boot.ts';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { CountryPicker } from '../../shared/country-picker.tsx';

export interface AddressDraft {
  lines: string;
  city: string;
  region: string;
  postal: string;
  country: string;
}

export function useNoAddress(): AddressDraft {
  return { lines: '', city: '', region: '', postal: '', country: useBootSession().data?.country ?? '' };
}

export function useExamplePhone(): string {
  return examplePhone(useBootSession().data?.country ?? null);
}

interface PostalAddress {
  lines: string[];
  city: string;
  region: string | null;
  postalCode: string | null;
  country: string;
}

export function addressOf(a: AddressDraft): PostalAddress | null {
  const lines = a.lines.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !a.city.trim() || a.country.trim().length !== 2) return null;
  return { lines, city: a.city.trim(), region: a.region.trim() || null, postalCode: a.postal.trim() || null, country: a.country.trim().toUpperCase() };
}

const NO_COUNTRY: AddressDraft = { lines: '', city: '', region: '', postal: '', country: '' };

export function draftOf(a: PostalAddress | null, empty: AddressDraft = NO_COUNTRY): AddressDraft {
  return a === null ? empty : { lines: a.lines.join('\n'), city: a.city, region: a.region ?? '', postal: a.postalCode ?? '', country: a.country };
}

export function AddressFields({ id, label, value, onChange }: { id: string; label: string; value: AddressDraft; onChange: (next: AddressDraft) => void }) {
  const { t } = useApp();
  const field = (key: Exclude<keyof AddressDraft, 'lines' | 'country'>, text: MessageKey) => (
    <FieldRow label={t(text)} htmlFor={`${id}-${key}`}>
      <Input id={`${id}-${key}`} value={value[key]} onChange={(e) => onChange({ ...value, [key]: e.target.value })} />
    </FieldRow>
  );
  return (
    <>
      <FieldRow label={label} htmlFor={`${id}-lines`}>
        <Textarea id={`${id}-lines`} value={value.lines} onChange={(e) => onChange({ ...value, lines: e.target.value })} className="min-h-16" />
      </FieldRow>
      {field('city', 'messaging.phone.city')}
      {field('region', 'messaging.phone.region')}
      {field('postal', 'messaging.phone.postalCode')}
      <FieldRow label={t('messaging.phone.country')} htmlFor={`${id}-country`}>
        <CountryPicker id={`${id}-country`} value={value.country} onChange={(country) => onChange({ ...value, country })} />
      </FieldRow>
    </>
  );
}
