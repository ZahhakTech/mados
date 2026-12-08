// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Mono, Sheet, SheetContent } from '@mados/ui';
import { ArrowDown, ArrowUp, Copy, FileText, Plus, Settings2, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApi } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { useAct } from '../../money/common.tsx';
import { PROJECT_READS } from '../common.tsx';
import { AddPageDialog, PageSettings } from '../project/page-detail.tsx';
import type { Project } from '../types.ts';

export function PagesSheet({ open, onOpenChange, project: given, pageId, onOpen, onChanged: told }: { open: boolean; onOpenChange: (open: boolean) => void; project: Project; pageId: string; onOpen: (pageId: string) => void; onChanged: () => void }) {
  const { t } = useApp();
  const act = useAct();
  const api = useApi();
  const [project, setProject] = useState<Project>(given);
  const refresh = () => void api.call('sites.projects.get', { id: given.id }).then((now) => setProject(now as Project), () => undefined);
  useEffect(() => {
    if (open) refresh();
  }, [open, given.id]);
  const onChanged = () => {
    refresh();
    told();
  };
  const [adding, setAdding] = useState(false);
  const [settingsOf, setSettingsOf] = useState<string | null>(null);
  const steps = project.type === 'funnel';
  const shown = project.pages.find((p) => p.id === settingsOf);

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent title={steps ? t('sites.project.steps') : t('sites.project.pages')} closeLabel={t('shell.close')} className="w-110" data-testid="editor-pages">
          {shown ? (
            <div className="flex flex-col gap-3">
              <Button variant="ghost" size="sm" className="self-start" onClick={() => setSettingsOf(null)}>
                {t('sites.editor.allPages')}
              </Button>
              <PageSettings key={`${shown.id}:${project.version}`} project={project} page={shown} onSaved={onChanged} />
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <ol className="flex flex-col gap-1">
                {project.pages.map((p, i) => {
                  const before = i > 1 ? (project.pages[i - 2]?.id ?? null) : null;
                  const below = project.pages[i + 1]?.id;
                  return (
                    <li key={p.id} className={p.id === pageId ? 'flex items-center gap-1 rounded-md bg-selected p-1' : 'flex items-center gap-1 rounded-md p-1 hover:bg-hover'} data-testid="editor-page-row">
                      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 px-1 text-start" onClick={() => onOpen(p.id)} aria-current={p.id === pageId ? 'page' : undefined}>
                        {steps ? <Mono className="w-5 shrink-0 text-mono-meta text-text-muted">{i + 1}</Mono> : <Icon icon={FileText} size="sm" className="shrink-0 text-text-muted" />}
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-body-medium text-text">{p.name}</span>
                          <Mono className="truncate text-mono-meta text-text-muted">{p.path}</Mono>
                        </span>
                      </button>
                      <Button size="icon-sm" variant="ghost" aria-label={t('sites.page.moveUp')} disabled={i === 0} onClick={() => void act({ tool: 'sites.pages.update', input: { projectId: project.id, pageId: p.id, after: before, expectedVersion: project.version }, done: () => t('sites.page.moved', { name: p.name }), refresh: PROJECT_READS }).then(onChanged)}>
                        <Icon icon={ArrowUp} size="sm" />
                      </Button>
                      <Button size="icon-sm" variant="ghost" aria-label={t('sites.page.moveDown')} disabled={below === undefined} onClick={() => below && void act({ tool: 'sites.pages.update', input: { projectId: project.id, pageId: p.id, after: below, expectedVersion: project.version }, done: () => t('sites.page.moved', { name: p.name }), refresh: PROJECT_READS }).then(onChanged)}>
                        <Icon icon={ArrowDown} size="sm" />
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={t('sites.page.duplicate')}
                        onClick={() => void act({ tool: 'sites.pages.create', input: { projectId: project.id, name: t('sites.page.copyName', { name: p.name }), path: `${p.path === '/' ? '' : p.path}/copy`, after: p.id, duplicateOf: p.id, expectedVersion: project.version }, done: () => t('sites.page.duplicated', { name: p.name }), refresh: PROJECT_READS }).then(onChanged)}
                        data-testid="editor-page-copy"
                      >
                        <Icon icon={Copy} size="sm" />
                      </Button>
                      <Button size="icon-sm" variant="ghost" aria-label={t('sites.editor.pageSettings')} onClick={() => setSettingsOf(p.id)} data-testid="editor-page-settings">
                        <Icon icon={Settings2} size="sm" />
                      </Button>
                      <Button size="icon-sm" variant="ghost" aria-label={t('sites.page.delete')} disabled={project.pages.length <= 1 || p.id === pageId} onClick={() => void act({ tool: 'sites.pages.delete', input: { projectId: project.id, pageId: p.id, expectedVersion: project.version }, done: () => t('sites.page.deleted', { name: p.name }), refresh: PROJECT_READS }).then(onChanged)}>
                        <Icon icon={Trash2} size="sm" />
                      </Button>
                    </li>
                  );
                })}
              </ol>
              <Button variant="secondary" className="self-start" onClick={() => setAdding(true)} data-testid="editor-page-add">
                <Icon icon={Plus} size="sm" />
                {steps ? t('sites.page.addStep') : t('sites.page.add')}
              </Button>
            </div>
          )}
        </SheetContent>
      </Sheet>
      <AddPageDialog
        open={adding}
        project={project}
        onClose={() => setAdding(false)}
        onAdded={(id) => {
          setAdding(false);
          onChanged();
          onOpen(id);
        }}
      />
    </>
  );
}
