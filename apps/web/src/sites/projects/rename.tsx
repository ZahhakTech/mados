// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Dialog, DialogContent, FieldRow, Icon, Input, Notice } from '@mados/ui';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import type { ToolCallError } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import { useAct } from '../../money/common.tsx';
import { PROJECT_READS } from '../common.tsx';
import { FORM_READS } from '../forms/common.ts';

export function RenameDialog({ project, open, onClose }: { project: { id: string; name: string }; open: boolean; onClose: () => void }) {
  const { t } = useApp();
  const act = useAct();
  const [name, setName] = useState(project.name);
  const [error, setError] = useState<ToolCallError | null>(null);
  const [seen, setSeen] = useState(open);
  if (open !== seen) {
    setSeen(open);
    if (open) {
      setName(project.name);
      setError(null);
    }
  }
  const submit = async () => {
    const next = name.trim();
    if (!next) return;
    const done = await act({
      tool: 'sites.projects.rename',
      input: { id: project.id, name: next },
      done: () => t('sites.rename.done', { name: next }),
      refresh: [...PROJECT_READS, ...FORM_READS],
      onError: (refused) => {
        setError(refused);
        return true;
      },
    });
    if (done) onClose();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent title={t('sites.rename.title')} closeLabel={t('shell.close')} data-testid="rename-dialog">
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {error && !error.fieldMessage('name') ? <Notice tone="danger" title={t('sites.page.notSaved')} description={error.message} /> : null}
          <FieldRow label={t('sites.create.name')} htmlFor="rename-name" error={error?.fieldMessage('name') ?? null}>
            <Input id="rename-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} data-testid="rename-name" />
          </FieldRow>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={onClose}>
              {t('records.cancel')}
            </Button>
            <Button variant="primary" type="submit" disabled={!name.trim() || name.trim() === project.name} data-testid="rename-submit">
              {t('sites.rename.submit')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectTitle({ project }: { project: { id: string; name: string } }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="group inline-flex max-w-full items-center gap-1.5 rounded-sm text-start hover:text-text-secondary" title={t('sites.rename.title')} onClick={() => setOpen(true)} data-testid="project-title">
        <span className="truncate">{project.name}</span>
        <Icon icon={Pencil} size="xs" className="shrink-0 text-text-muted opacity-60 group-hover:opacity-100" />
        <span className="sr-only">{t('sites.rename.title')}</span>
      </button>
      <RenameDialog project={project} open={open} onClose={() => setOpen(false)} />
    </>
  );
}
