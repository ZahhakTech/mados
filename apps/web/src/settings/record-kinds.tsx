// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cn, Icon } from '@mados/ui';
import { Boxes, Building2, CheckSquare, FolderKanban, Target, UserRound, type LucideIcon } from 'lucide-react';
import { useState, type ComponentType, type ReactNode } from 'react';
import { useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import type { MessageKey } from '../i18n/translator.ts';

const BUILT_IN: readonly { kind: string; label: MessageKey; icon: LucideIcon }[] = [
  { kind: 'contact', label: 'records.contact.many', icon: UserRound },
  { kind: 'company', label: 'records.company.many', icon: Building2 },
  { kind: 'opportunity', label: 'records.opportunity.many', icon: Target },
  { kind: 'task', label: 'records.task.many', icon: CheckSquare },
  { kind: 'project', label: 'records.project.many', icon: FolderKanban },
];

export function ForEachKind({ section: Section }: { section: ComponentType<{ kind: string; kinds?: ReactNode }> }) {
  const { t } = useApp();
  const objects = useToolQuery('custom-objects.list', {});
  const [kind, setKind] = useState('contact');
  const choices = [...BUILT_IN.map((k) => ({ kind: k.kind, label: t(k.label), icon: k.icon })), ...(objects.data?.objects ?? []).map((o) => ({ kind: o.kind, label: o.plural, icon: Boxes }))];
  const kinds = (
    <div role="radiogroup" aria-label={t('settings.kind.for')} className="flex flex-wrap gap-2" data-testid="settings-kind">
      {choices.map((c) => {
        const on = c.kind === kind;
        return (
          <button
            key={c.kind}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => setKind(c.kind)}
            className={cn(
              'inline-flex h-control items-center gap-2 rounded-md border px-3 text-body-medium transition-colors',
              on ? 'border-accent bg-accent-soft text-text-accent' : 'border-border-strong bg-surface text-text-secondary shadow-xs hover:bg-hover hover:text-text',
            )}
            data-testid={`settings-kind-${c.kind}`}
          >
            <Icon icon={c.icon} size="sm" />
            {c.label}
          </button>
        );
      })}
    </div>
  );
  return <Section key={kind} kind={kind} kinds={kinds} />;
}
