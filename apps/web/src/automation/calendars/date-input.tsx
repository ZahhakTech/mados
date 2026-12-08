// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Input } from '@mados/ui';
import { useEffect, useRef, useState, type ComponentProps } from 'react';

export function saneDate(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  if (year < 1900 || year > 2199) return null;
  const at = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== value ? null : value;
}

const SETTLE_MS = 300;

export function DateInput({ value, onDate, ...props }: { value: string; onDate: (date: string) => void } & Omit<ComponentProps<typeof Input>, 'type' | 'value' | 'onChange'>) {
  const [text, setText] = useState(value);
  const timer = useRef<number | null>(null);
  useEffect(() => setText(value), [value]);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return (
    <Input
      {...props}
      type="date"
      value={text}
      onChange={(e) => {
        const next = e.target.value;
        setText(next);
        if (timer.current !== null) window.clearTimeout(timer.current);
        const date = saneDate(next);
        if (date && date !== value) timer.current = window.setTimeout(() => onDate(date), SETTLE_MS);
      }}
    />
  );
}
