// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, EmptyState, Icon, Notice, PageHeader, Skeleton, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@mados/ui';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { FolderKanban, FolderPlus, Plus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useApi, useOptionalApi, useToolQuery } from '../api/api-context.tsx';
import { useApp } from '../app-context.tsx';
import { projectKind, taskKind } from '../records/kinds.ts';
import { RecordList } from '../records/list/record-list.tsx';
import type { Filter } from '../records/types.ts';
import type { TasksView } from './search.ts';
import { ViewSwitch } from '../records/list/view-switch.tsx';
import { FolderItem, FolderNameForm, FolderPath, MoveMenu, folderPath } from '../records/folders.tsx';
import { RecordPage } from '../records/page/record-page.tsx';
import { useChange } from '../records/page/side-cards.tsx';
import { OwnerName } from '../records/values.tsx';
import { AddProjectDialog, AddTaskDialog } from '../tasks/add-dialogs.tsx';
import { TaskToggle, useTaskDone, type Project, type Task } from '../tasks/shared.tsx';
import { AssigneesCard, RemindersCard, RepeatCard, StatusCard, WaitsCard } from '../tasks/task-cards.tsx';
import { TaskTable } from '../tasks/task-table.tsx';
import { TaskBoard } from '../tasks/board.tsx';
import { FromTemplateButton, SaveTemplateButton } from '../tasks/templates.tsx';
import { ModulePage } from '../pages/module-page.tsx';

function useTaskChoices() {
  const statuses = useToolQuery('tasks.statuses.get', {});
  const projects = useToolQuery('projects.list', {});
  const statusNames = statuses.data?.statuses.map((s) => s.name);
  const projectList = projects.data?.projects;
  const kind = useMemo(() => taskKind(statusNames ?? [], projectList ?? []), [JSON.stringify(statusNames), projectList]);
  return { kind, projects };
}

export function TasksScreen() {
  const { subAccountId } = useParams({ from: '/s/$subAccountId/tasks' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="tasks" />;
  return <Tasks key={subAccountId} subAccountId={subAccountId} />;
}

function Tasks({ subAccountId }: { subAccountId: string }) {
  const { t } = useApp();
  const api = useApi();
  const navigate = useNavigate();
  const search = useSearch({ from: '/s/$subAccountId/tasks' });
  const view = search.view ?? 'mine';
  const { kind, projects } = useTaskChoices();
  const [adding, setAdding] = useState(false);
  const { toggle } = useTaskDone();

  const views = {
    items: (['mine', 'all', 'overdue', 'done'] as const).map((id) => ({ id, label: t(id === 'mine' ? 'tasks.view.mine' : id === 'all' ? 'tasks.view.all' : id === 'overdue' ? 'tasks.quick.overdue' : 'tasks.quick.done') })),
    current: view,
    onChange: (next: string) => void navigate({ to: '/s/$subAccountId/tasks', params: { subAccountId }, search: { view: next as TasksView } }),
  };
  const open: Filter = { field: 'done', op: 'is', value: false };
  const baseFilter: Filter =
    view === 'mine' ? { all: [{ field: 'assigneeIds', op: 'is', value: api.session.userId }, open] } : view === 'overdue' ? { field: 'overdue', op: 'is', value: true } : view === 'done' ? { field: 'done', op: 'is', value: true } : open;

  if (view === 'projects') return <ProjectsView subAccountId={subAccountId} />;

  return (
    <>
      <RecordList
        key={view}
        kind={kind}
        subAccountId={subAccountId}
        title={views.items.find((v) => v.id === view)?.label ?? t('tasks.view.mine')}
        baseFilter={baseFilter}
        views={views}
        rowLead={(row) => <TaskToggle task={row as Task} onToggle={(task) => void toggle(task)} />}
        actions={
          <Button variant="primary" onClick={() => setAdding(true)} data-testid="add-task-button">
            <Icon icon={Plus} size="sm" />
            {t('tasks.add.button')}
          </Button>
        }
      />
      <AddTaskDialog open={adding} onClose={() => setAdding(false)} projects={projects.data?.projects ?? []} assignMe={view === 'mine'} />
    </>
  );
}

function ProjectsView({ subAccountId }: { subAccountId: string }) {
  const { t, format } = useApp();
  const projects = useToolQuery('projects.list', {});
  const [adding, setAdding] = useState(false);
  const api = useApi();
  const change = useChange();
  const refresh = () => api.cache.invalidate('projects.list');
  const [folderId, setFolderId] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ id: string | null; name: string } | null>(null);
  const folders = projects.data?.folders ?? [];
  const at = folders.some((f) => f.id === folderId) ? folderId : null;
  const subfolders = folders.filter((f) => f.parentId === at);
  const list = (projects.data?.projects ?? []).filter((p) => p.folderId === at);
  const saveName = async () => {
    if (!naming) return;
    const name = naming.name.trim();
    const done = await change({
      tool: naming.id ? 'projects.folders.update' : 'projects.folders.create',
      input: naming.id ? { id: naming.id, name } : { name, ...(at ? { parentId: at } : {}) },
      done: naming.id ? t('tasks.projects.folderRenamed', { name }) : t('tasks.projects.folderMade', { name }),
      after: refresh,
    });
    if (done) setNaming(null);
  };

  return (
    <div className="flex min-h-full flex-col" data-testid="projects-view">
      <PageHeader
        title={t('tasks.view.projects')}
        description={projects.data ? t('records.list.count', { count: format.number(list.length), records: t('records.project.many') }) : null}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => setNaming({ id: null, name: '' })} data-testid="projects-new-folder">
              <Icon icon={FolderPlus} size="sm" />
              {t('tasks.projects.newFolder')}
            </Button>
            <FromTemplateButton subAccountId={subAccountId} />
            <Button variant="primary" onClick={() => setAdding(true)} data-testid="add-project-button">
              <Icon icon={Plus} size="sm" />
              {t('tasks.projects.add')}
            </Button>
          </div>
        }
      />
      <div className="flex min-h-card-header flex-wrap items-center gap-2 px-4 py-3 md:px-6" role="toolbar" aria-label={t('records.list.toolbar')}>
        <FolderPath path={folderPath(folders, at)} top={t('tasks.projects.allFolders')} onOpen={setFolderId} testId="projects-path" />
      </div>
      <div className="px-4 pb-6 md:px-6">
        {naming ? (
          <div className="pb-3">
            <FolderNameForm value={naming.name} onChange={(name) => setNaming({ ...naming, name })} onSave={() => void saveName()} onCancel={() => setNaming(null)} testId="projects-folder" />
          </div>
        ) : null}
        {projects.error ? <Notice tone="danger" title={t('records.list.error', { records: t('records.project.many') })} description={projects.error.message} /> : null}
        <div className="overflow-x-auto">
          <Table aria-label={t('records.project.many')}>
            <TableHeader>
              <tr>
                <TableHead>{t('records.field.name')}</TableHead>
                <TableHead>{t('tasks.projects.progress')}</TableHead>
                <TableHead>{t('records.project.field.dueOn')}</TableHead>
                <TableHead>{t('records.field.owner')}</TableHead>
              </tr>
            </TableHeader>
            <TableBody>
              {projects.loading
                ? Array.from({ length: 4 }, (_, i) => (
                    <TableRow key={i}>
                      <TableCell>
                        <Skeleton className="w-32" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="w-16" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="w-20" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="w-16" />
                      </TableCell>
                    </TableRow>
                  ))
                : subfolders.map((folder) => (
                    <TableRow key={folder.id} data-testid="projects-folder" data-name={folder.name}>
                      <TableCell colSpan={4}>
                        <span className="flex items-center gap-2">
                          <FolderItem
                            folder={folder}
                            onOpen={() => setFolderId(folder.id)}
                            onRename={() => setNaming({ id: folder.id, name: folder.name })}
                            onDelete={() => void change({ tool: 'projects.folders.delete', input: { id: folder.id }, done: t('tasks.projects.folderDeleted', { name: folder.name }), after: refresh })}
                            deleteLabel={t('tasks.projects.deleteFolder')}
                            testId="projects-folder"
                          />
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
              {projects.loading
                ? null
                : list.map((project) => (
                    <TableRow key={project.id} data-testid="project-row" data-name={project.name}>
                      <TableCell className="text-body-medium">
                        <span className="flex items-center gap-2">
                          <Link to="/s/$subAccountId/tasks/projects/$recordId" params={{ subAccountId, recordId: project.id }} className="truncate text-text hover:underline">
                            {project.name}
                          </Link>
                          {project.private ? <Badge>{t('records.project.field.private')}</Badge> : null}
                        </span>
                      </TableCell>
                      <TableCell className="text-text-secondary">
                        <Badge tone={project.progress.total > 0 && project.progress.done === project.progress.total ? 'success' : 'neutral'} data-testid="project-progress">
                          {t('tasks.progress', { done: format.number(project.progress.done), total: format.number(project.progress.total) })}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-text-secondary">{project.dueOn ? format.date(new Date(`${project.dueOn}T12:00:00Z`)) : null}</TableCell>
                      <TableCell className="text-text-secondary">
                        <span className="flex items-center justify-between gap-2">
                          <OwnerName ownerId={project.ownerId} />
                          <MoveMenu
                            folders={folders}
                            at={at}
                            label={t('tasks.projects.move', { name: project.name })}
                            top={t('tasks.projects.toTop')}
                            onMove={(target) =>
                              void change({
                                tool: 'projects.move',
                                input: { id: project.id, folderId: target },
                                done: target === null ? t('tasks.projects.movedTop', { name: project.name }) : t('tasks.projects.moved', { name: project.name, folder: folders.find((f) => f.id === target)?.name ?? '' }),
                                after: refresh,
                              })
                            }
                            testId="project-move"
                          />
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
            </TableBody>
          </Table>
          {!projects.loading && !projects.error && list.length === 0 && subfolders.length === 0 ? (
            <EmptyState icon={FolderKanban} title={t('records.project.empty')} description={t('records.project.emptyDescription')} />
          ) : null}
        </div>
      </div>
      <AddProjectDialog open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

export function TaskScreen() {
  const { subAccountId, recordId } = useParams({ from: '/s/$subAccountId/tasks/$recordId' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="tasks" />;
  return <TaskPage key={recordId} subAccountId={subAccountId} recordId={recordId} />;
}

function TaskPage({ subAccountId, recordId }: { subAccountId: string; recordId: string }) {
  const { t } = useApp();
  const api = useApi();
  const { kind, projects } = useTaskChoices();
  const getKey = `tasks.get ${JSON.stringify({ id: recordId })}`;
  const saved = (result: Task | null) => {
    if (result) api.cache.set(getKey, result);
  };
  const { toggle } = useTaskDone(saved);

  return (
    <>
      <RecordPage
        kind={kind}
        subAccountId={subAccountId}
        recordId={recordId}
        headerExtra={(row) => {
          const task = row as Task;
          const project = projects.data?.projects.find((p) => p.id === task.projectId);
          return (
            <>
              {task.done ? <Badge tone="success">{t('tasks.state.done')}</Badge> : task.overdue ? <Badge tone="danger">{t('tasks.state.overdue')}</Badge> : <Badge>{t('tasks.state.open')}</Badge>}
              {project ? (
                <Link to="/s/$subAccountId/tasks/projects/$recordId" params={{ subAccountId, recordId: project.id }} className="text-text-accent hover:underline" data-testid="task-project">
                  {project.name}
                </Link>
              ) : null}
              {task.parentId ? (
                <Link to="/s/$subAccountId/tasks/$recordId" params={{ subAccountId, recordId: task.parentId }} className="text-text-accent hover:underline">
                  {t('tasks.parent')}
                </Link>
              ) : null}
            </>
          );
        }}
        headerActions={(row) => {
          const task = row as Task;
          return (
            <Button variant={task.done ? 'secondary' : 'primary'} onClick={() => void toggle(task)} data-testid={task.done ? 'task-reopen' : 'task-complete'}>
              {task.done ? t('tasks.reopen') : t('tasks.complete')}
            </Button>
          );
        }}
        main={(row) => {
          const task = row as Task;
          return (
            <>
              <WaitsCard task={task} subAccountId={subAccountId} onSaved={() => api.cache.invalidate('tasks.get')} />
              {task.parentId === null ? (
                <TaskTable
                  title={t('tasks.subtasks.title')}
                  subAccountId={subAccountId}
                  filter={{ field: 'parentId', op: 'is', value: task.id }}
                  adds={{ parentId: task.id }}
                  addLabel={t('tasks.subtasks.add')}
                  testId="subtasks"
                />
              ) : null}
            </>
          );
        }}
        side={(row) => (
          <>
            <StatusCard task={row as Task} onSaved={saved} />
            <AssigneesCard task={row as Task} onSaved={saved} />
            <RemindersCard task={row as Task} onSaved={saved} />
            <RepeatCard task={row as Task} />
          </>
        )}
      />
    </>
  );
}

export function ProjectScreen() {
  const { subAccountId, recordId } = useParams({ from: '/s/$subAccountId/tasks/projects/$recordId' });
  const api = useOptionalApi();
  if (!api) return <ModulePage module="tasks" />;
  return (
    <RecordPage
      key={recordId}
      kind={projectKind}
      subAccountId={subAccountId}
      recordId={recordId}
      headerExtra={(row) => <ProjectBadges project={row as Project} />}
      headerActions={(row) => <SaveTemplateButton project={row as Project} />}
      wide={(row) => <ProjectWork project={row as Project} subAccountId={subAccountId} />}
    />
  );
}

function ProjectWork({ project, subAccountId }: { project: Project; subAccountId: string }) {
  const { t } = useApp();
  const [view, setView] = useState<'board' | 'list'>('board');
  return (
    <div className="flex flex-col gap-3">
      <div className="w-fit">
        <ViewSwitch
          label={t('tasks.views')}
          views={[
            { id: 'board', label: t('tasks.view.board') },
            { id: 'list', label: t('tasks.view.list') },
          ]}
          value={view}
          onChange={setView}
        />
      </div>
      {view === 'board' ? <TaskBoard projectId={project.id} subAccountId={subAccountId} /> : <ProjectTasks project={project} subAccountId={subAccountId} />}
    </div>
  );
}

function ProjectBadges({ project }: { project: Project }) {
  const { t, format } = useApp();
  return (
    <>
      <Badge data-testid="project-progress">{t('tasks.progress', { done: format.number(project.progress.done), total: format.number(project.progress.total) })}</Badge>
      {project.private ? <Badge>{t('records.project.field.private')}</Badge> : null}
    </>
  );
}

function ProjectTasks({ project, subAccountId }: { project: Project; subAccountId: string }) {
  const { t } = useApp();
  return (
    <TaskTable
      title={t('records.task.many')}
      subAccountId={subAccountId}
      filter={{ field: 'projectId', op: 'is', value: project.id }}
      adds={{ projectId: project.id }}
      addLabel={t('tasks.projects.addTask')}
      testId="project-tasks"
    />
  );
}
