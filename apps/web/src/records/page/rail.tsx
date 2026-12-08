// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Icon, Tooltip, cn } from '@mados/ui';
import type { LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

export interface RailPanel {
  id: string;
  label: string;
  icon: LucideIcon;
  render: () => ReactNode;
}

export interface RecordRailProps {
  panels: readonly RailPanel[];
  initial: string;
  label: string;
  testIdPrefix: string;
  foldable?: boolean;
  panelClassName?: string;
  railClassName?: string;
  className?: string;
}

export function RecordRail({ panels, initial, label, testIdPrefix, foldable = false, panelClassName, railClassName, className }: RecordRailProps) {
  const [open, setOpen] = useState<string | null>(initial);
  const current = panels.find((p) => p.id === open) ?? null;
  return (
    <div className={cn('flex min-h-0 min-w-0', className)}>
      {current ? (
        <section aria-label={current.label} className={cn('flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto', panelClassName)} data-testid="rail-panel" data-panel={current.id}>
          {current.render()}
        </section>
      ) : null}
      <nav aria-label={label} className={cn('flex w-12 shrink-0 flex-col items-stretch gap-1 py-2', railClassName)}>
        {panels.map((panel) => {
          const on = panel.id === open;
          return (
            <Tooltip key={panel.id} label={panel.label} side="left">
              <button
                type="button"
                aria-label={panel.label}
                aria-pressed={on}
                onClick={() => setOpen(on && foldable ? null : panel.id)}
                className={cn(
                  'relative mx-auto inline-flex size-control items-center justify-center rounded-sm text-text-muted transition-colors hover:bg-hover hover:text-text',
                  on && 'bg-chip text-text hover:bg-chip',
                )}
                data-testid={`${testIdPrefix}${panel.id}`}
              >
                <Icon icon={panel.icon} size="md" />
              </button>
            </Tooltip>
          );
        })}
      </nav>
    </div>
  );
}
