// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Icon, Input, cn } from '@mados/ui';
import { Ban } from 'lucide-react';

const HEX = /^#[0-9a-f]{6}$/i;

export function accentHex(): string {
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  return HEX.test(accent) ? accent : '';
}

export function ColourInput({
  id,
  label,
  value,
  onChange,
  placeholder,
  disabled = false,
  testId,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  testId?: string;
}) {
  const swatch = HEX.test(value) ? value : null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="relative size-control shrink-0">
        <input
          type="color"
          aria-label={label}
          value={swatch ?? accentHex()}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className={cn('size-control cursor-pointer rounded-md border border-border-strong bg-surface p-0.5 disabled:cursor-not-allowed', swatch === null && 'opacity-0')}
          {...(testId ? { 'data-testid': `${testId}-pick` } : {})}
        />
        {swatch === null ? (
          <span aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-md border border-dashed border-border-strong bg-surface text-text-muted">
            <Icon icon={Ban} size="sm" />
          </span>
        ) : null}
      </span>
      <Input
        id={id}
        className="w-32 font-mono"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value.trim())}
        {...(testId ? { 'data-testid': testId } : {})}
      />
    </div>
  );
}
