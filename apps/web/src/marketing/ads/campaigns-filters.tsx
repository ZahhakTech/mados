// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Checkbox, Icon, Menu, MenuContent, MenuItem, MenuTrigger, Popover, PopoverContent, PopoverTrigger, Tag, cn } from '@mados/ui';
import { Check, ChevronDown, type LucideIcon } from 'lucide-react';
import { useApp } from '../../app-context.tsx';
import { useNetworkLabel } from './common.tsx';

export function NetworkPicker({ networks, value, onChange }: { networks: readonly string[]; value: readonly string[] | undefined; onChange: (next: string[] | undefined) => void }) {
  const { t } = useApp();
  const label = useNetworkLabel();
  const chosen = (value ?? []).filter((n) => networks.includes(n));
  const all = chosen.length === 0;
  const toggle = (network: string, on: boolean) => {
    const next = on ? [...chosen, network] : chosen.filter((n) => n !== network);
    onChange(next.length === 0 || next.length === networks.length ? undefined : next);
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-control w-64 max-w-full min-w-0 items-center gap-1.5 rounded-sm border border-border-strong bg-surface ps-1.5 pe-2.5 text-body text-text shadow-xs transition-colors focus-visible:border-accent focus-visible:shadow-focus focus-visible:outline-none"
          aria-label={t('ads.campaigns.networks')}
          data-testid="ads-campaigns-networks"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {all ? (
              <span className="truncate ps-1 text-text-secondary">{t('ads.campaigns.allNetworks')}</span>
            ) : (
              chosen.map((n) => (
                <Tag key={n} className="shrink-0" data-network={n}>
                  {label(n)}
                </Tag>
              ))
            )}
          </span>
          <Icon icon={ChevronDown} size="sm" className="shrink-0 text-text-muted" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-1.5" data-testid="ads-campaigns-networks-list">
        <label className="flex h-control cursor-default items-center gap-2 rounded-sm px-2 text-body text-text hover:bg-hover">
          <Checkbox checked={all} onCheckedChange={() => onChange(undefined)} data-testid="ads-campaigns-network-all" />
          {t('ads.campaigns.allNetworks')}
        </label>
        {networks.map((n) => (
          <label key={n} className="flex h-control cursor-default items-center gap-2 rounded-sm px-2 text-body text-text hover:bg-hover">
            <Checkbox checked={!all && chosen.includes(n)} onCheckedChange={(on) => toggle(n, on === true)} data-testid={`ads-campaigns-network-${n}`} />
            {label(n)}
          </label>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export function PillSelect<V extends string>({ icon, label, value, options, onChange, testId }: { icon: LucideIcon; label: string; value: V; options: readonly { value: V; label: string }[]; onChange: (next: V) => void; testId: string }) {
  const current = options.find((o) => o.value === value);
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="inline-flex h-control items-center gap-1.5 rounded-full border border-border-strong bg-chip ps-2.5 pe-1 text-small-medium text-text-secondary transition-colors hover:bg-hover focus-visible:border-accent focus-visible:shadow-focus focus-visible:outline-none data-[state=open]:border-accent"
          data-testid={testId}
          data-value={value}
        >
          <Icon icon={icon} size="sm" />
          {label}
          <span className="rounded-full bg-surface px-2 py-0.5 text-small-medium text-text shadow-xs">{current?.label}</span>
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="min-w-48">
        {options.map((o) => (
          <MenuItem key={o.value} onSelect={() => onChange(o.value)} data-testid={`${testId}-${o.value}`} className={cn(o.value === value && 'text-text-accent')}>
            <span className="flex-1">{o.label}</span>
            {o.value === value ? <Icon icon={Check} size="sm" /> : null}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
