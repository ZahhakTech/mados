// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Input } from '@mados/ui';
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../../../app-context.tsx';
import { addPath, isDefaultPath } from '../graph.ts';
import type { Branch } from '../types.ts';
import { filterOf, SegmentsEditor, segmentsOf, useConditionFields, type ConditionField } from './conditions.tsx';
import type { FormProps } from './fields.tsx';

function BranchCard({
  branch,
  index,
  fields,
  onChange,
  onRemove,
  readOnly,
}: {
  branch: Branch;
  index: number;
  fields: readonly ConditionField[];
  onChange: (change: Partial<Branch>, soon?: boolean) => void;
  onRemove: (() => void) | null;
  readOnly: boolean;
}) {
  const { t } = useApp();
  const [open, setOpen] = useState(true);
  const shape = segmentsOf(branch.condition);
  const fallback = t('automation.panel.ifElse.branchN', { n: index + 1 });
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-surface p-2" data-testid="if-branch">
      <div className="flex items-center gap-1">
        <Button size="icon-sm" variant="ghost" aria-expanded={open} aria-label={open ? t('automation.panel.ifElse.fold') : t('automation.panel.ifElse.unfold')} onClick={() => setOpen(!open)}>
          <Icon icon={open ? ChevronDown : ChevronRight} size="sm" />
        </Button>
        <Input aria-label={t('automation.panel.branchName')} value={branch.name ?? ''} placeholder={fallback} readOnly={readOnly} onChange={(e) => onChange({ name: e.target.value })} />
        {onRemove && !readOnly ? (
          <Button size="icon-sm" variant="ghost" aria-label={t('automation.panel.removeBranch')} onClick={onRemove}>
            <Icon icon={Trash2} size="sm" />
          </Button>
        ) : null}
      </div>
      {open ? (
        shape === null ? (
          <p className="text-caption text-text-muted">{t('automation.panel.complexCondition')}</p>
        ) : (
          <>
            {shape.segments.length === 0 ? <p className="text-caption text-text-muted">{t('automation.panel.ifElse.always')}</p> : null}
            <SegmentsEditor
            value={shape}
            fields={fields}
            readOnly={readOnly}
            onChange={(next) => onChange({ condition: filterOf(next) ?? undefined }, true)}
            />
          </>
        )
      ) : null}
    </div>
  );
}

export function IfElseForm({ step, definition, set, readOnly, onRemoveBranch }: FormProps) {
  const { t } = useApp();
  const fields = useConditionFields(definition, step.id);
  const branches = step.branches ?? [];
  const setBranch = (id: string, change: Partial<Branch>, soon = true) => set({ branches: branches.map((b) => (b.id === id ? { ...b, ...change } : b)) }, soon);
  const tried = branches.filter((_, i) => !isDefaultPath(step, i));
  const none = branches.find((_, i) => isDefaultPath(step, i));
  return (
    <div className="flex flex-col gap-3" data-testid="branch-list">
      <span className="text-small-medium text-text-secondary">{t('automation.panel.branches')}</span>
      {tried.map((branch, i) => (
        <BranchCard
          key={branch.id}
          branch={branch}
          index={i}
          fields={fields}
          readOnly={readOnly}
          onChange={(change, soon) => setBranch(branch.id, change, soon)}
          onRemove={tried.length > 1 ? () => onRemoveBranch(branch.id) : null}
        />
      ))}
      {!readOnly ? (
        <Button size="sm" variant="secondary" className="self-start" onClick={() => set({ branches: addPath(step).branches }, false)} data-testid="add-branch">
          <Icon icon={Plus} size="sm" />
          {t('automation.panel.addBranch')}
        </Button>
      ) : null}
      {none ? (
        <div className="flex flex-col gap-1 rounded-md border border-dashed border-border bg-surface-subtle p-3" data-testid="none-branch">
          <span className="text-body-medium text-text">{none.name || t('automation.panel.ifElse.none')}</span>
          <span className="text-small text-text-secondary">{t('automation.panel.ifElse.noneSays')}</span>
        </div>
      ) : null}
    </div>
  );
}
