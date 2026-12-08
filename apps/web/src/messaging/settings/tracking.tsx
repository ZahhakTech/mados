// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Icon, Skeleton, Switch } from '@mados/ui';
import { Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import type { ToolInput, ToolOutput } from '../../api/tools.generated.ts';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { SettingsToggle } from '../../settings/section.tsx';
import { useSettingsAccess, useSettingsChange } from '../../settings/access.tsx';

type Read = ToolOutput<'settings.get'>;
type Switchable = 'opens' | 'clicks';

const BUILT_IN: Record<Switchable, boolean> = { opens: true, clicks: true };

const TRACKING_READS = ['settings.get'] as const;

type Source = Read['source'];

export function SettingSource({ source, locked, field, className }: { source: Source; locked: boolean; field?: string; className?: string }) {
  const { t } = useApp();
  return (
    <span className={className ?? 'inline-flex items-center gap-1 text-small text-text-muted'} data-testid="setting-source" data-source={source} data-field={field}>
      {locked ? <Icon icon={Lock} size="xs" /> : null}
      {t(`privacy.source.${source}` as MessageKey)}
    </span>
  );
}

export function fieldSource(read: Read, field: string): Source {
  const held = read.sources?.[field];
  return typeof held === 'string' ? held : read.source;
}

function valueOf(read: Read, field: Switchable): boolean {
  const value: unknown = read.value;
  const held: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, field) : undefined;
  return typeof held === 'boolean' ? held : BUILT_IN[field];
}

export function rulesOf(read: Read): number {
  const value: unknown = read.value;
  const rules: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'emailRules') : undefined;
  return Array.isArray(rules) ? rules.length : 0;
}

export function useTracking() {
  return useToolQuery('settings.get', { key: 'tracking' });
}

export function TrackingToggle({ read, field, label, hint, testId }: { read: Read; field: Switchable; label: string; hint: string; testId: string }) {
  const { t } = useApp();
  const { change } = useSettingsChange();
  const { refused } = useSettingsAccess();
  const id = `tracking-${field}`;
  const flip = (on: boolean) => {
    const input: ToolInput<'tracking.set'> = field === 'opens' ? { opens: on } : { clicks: on };
    void change({ tool: 'tracking.set', input, done: () => t(on ? 'messaging.trackingSwitch.on' : 'messaging.trackingSwitch.off', { setting: label }), refresh: TRACKING_READS });
  };
  return (
    <SettingsToggle
      htmlFor={id}
      label={label}
      hint={
        <>
          {hint}
          <SettingSource source={fieldSource(read, field)} locked={read.locked} field={field} className="mt-1 flex items-center gap-1 text-small text-text-muted" />
        </>
      }
      control={<Switch id={id} checked={valueOf(read, field)} disabled={refused !== null || read.locked || !read.editable} onCheckedChange={flip} data-testid={testId} />}
    />
  );
}

export function TrackingLoading({ rows }: { rows: number }): ReactNode {
  return Array.from({ length: rows }, (_, i) => <Skeleton key={i} className="h-control w-full sm:col-span-2" />);
}
