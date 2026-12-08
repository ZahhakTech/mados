// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Input } from '@mados/ui';
import { ImagePlus, X } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../app-context.tsx';
import { MediaPicker } from './media-picker.tsx';

export function PictureInput({
  id,
  value,
  onChange,
  disabled = false,
  placeholder,
  clearLabel,
  testId,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  clearLabel?: string;
  testId?: string;
}) {
  const { t } = useApp();
  const [picking, setPicking] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);
  const shown = value !== '' && broken !== value;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={disabled}
          onClick={() => setPicking(true)}
          aria-label={t('money.picture.choose')}
          className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-dashed border-border-strong bg-surface-subtle text-text-muted hover:border-border-focus disabled:cursor-not-allowed"
          {...(testId ? { 'data-testid': `${testId}-preview` } : {})}
        >
          {shown ? <img src={value} alt="" className="size-full object-contain" onError={() => setBroken(value)} /> : <Icon icon={ImagePlus} size="md" />}
        </button>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" disabled={disabled} onClick={() => setPicking(true)} {...(testId ? { 'data-testid': `${testId}-pick` } : {})}>
            <Icon icon={ImagePlus} size="sm" />
            {value === '' ? t('money.picture.choose') : t('money.picture.change')}
          </Button>
          {value !== '' ? (
            <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onChange('')} {...(testId ? { 'data-testid': `${testId}-clear` } : {})}>
              <Icon icon={X} size="sm" />
              {clearLabel ?? t('money.picture.remove')}
            </Button>
          ) : null}
        </div>
      </div>
      <Input
        id={id}
        type="url"
        inputMode="url"
        className="text-small"
        value={value}
        placeholder={placeholder ?? t('money.picture.paste')}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value.trim())}
        {...(testId ? { 'data-testid': testId } : {})}
      />
      <MediaPicker open={picking} onOpenChange={setPicking} accept="image/*" onPick={(files) => (files[0] ? onChange(files[0].url) : undefined)} />
    </div>
  );
}
