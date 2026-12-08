// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { FieldRow, Input } from '@mados/ui';
import { useApp } from '../../app-context.tsx';

export function bookingLink(cal: { link: string; customSlug?: string | null }): string {
  return cal.customSlug ? `/book/${cal.customSlug}` : cal.link;
}

export function customSlugInput(typed: string): string | null {
  const name = typed.trim().toLowerCase();
  return name === '' ? null : name;
}

export function CustomLinkField({ id, value, onChange, error }: { id: string; value: string; onChange: (value: string) => void; error: string | null }) {
  const { t } = useApp();
  return (
    <FieldRow label={t('calendars.customLink.label')} htmlFor={id} error={error}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 font-mono text-mono-small text-text-muted">{`${window.location.host}/book/`}</span>
        <Input
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('calendars.customLink.placeholder')}
          className="min-w-0 flex-1 font-mono text-mono-small"
          aria-invalid={error ? true : undefined}
          data-testid={`${id}-input`}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <p className="pt-1 text-small text-text-muted">{t('calendars.customLink.hint')}</p>
    </FieldRow>
  );
}
