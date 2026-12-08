// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, cn } from '@mados/ui';

export interface ViewChoice<T extends string> {
  id: T;
  label: string;
}

export function ViewSwitch<T extends string>({ label, views, value, onChange }: { label: string; views: readonly ViewChoice<T>[]; value: T; onChange: (view: T) => void }) {
  return (
    <div className="flex h-control items-center gap-0.5 rounded-md border border-border-strong bg-surface p-0.5 shadow-xs" role="group" aria-label={label}>
      {views.map((view) => (
        <Button
          key={view.id}
          size="sm"
          variant="ghost"
          className={cn('h-full', view.id === value && 'bg-accent-soft text-text-accent hover:bg-accent-soft hover:text-text-accent')}
          aria-pressed={view.id === value}
          onClick={() => onChange(view.id)}
          data-testid={`view-${view.id}`}
        >
          {view.label}
        </Button>
      ))}
    </div>
  );
}
