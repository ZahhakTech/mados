// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Avatar, Button, Card, Icon, Input, Mono, Notice, Skeleton, Tag } from '@mados/ui';
import { Link } from '@tanstack/react-router';
import { Download, FileUp, FolderPlus, Paperclip, Trash2, UserRound } from 'lucide-react';
import { useRef, useState, type ChangeEvent } from 'react';
import { useApi, useToolQuery } from '../../api/api-context.tsx';
import type { ToolInput, ToolName, ToolOutput } from '../../api/tools.generated.ts';
import { ToolCallError, type ChangeResult } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import { useToast } from '../../shell/toasts.tsx';
import { FolderItem, FolderNameForm, FolderPath, MoveMenu, folderPath } from '../folders.tsx';
import { routeOfKind } from '../kinds.ts';
import type { RecordFile, RecordRow, TagRef } from '../types.ts';
import { undoEntry } from '../undo.ts';
import { PersonName } from '../../shared/people.tsx';

interface ChangeShow<T> {
  tool?: string;
  done: string;
  after: (result: T | null) => void;
  onError?: (error: ToolCallError) => boolean | Promise<boolean>;
}

function useShownChange() {
  const { t } = useApp();
  const api = useApi();
  const toast = useToast();
  return {
    api,
    run: async <T,>(call: () => Promise<ChangeResult<T>>, options: ChangeShow<T>): Promise<T | null> => {
      try {
        const { data: result, entryId } = await call();
        options.after(result);
        if (entryId === null) {
          toast({ message: options.done });
          return result;
        }
        toast({
          message: options.done,
          actionLabel: t('records.undo'),
          onAction: () =>
            void undoEntry(api, entryId, options.tool)
              .then((undone) => {
                options.after(null);
                toast({ message: undone.conflicts.length ? t('records.undoConflict', { reason: undone.conflicts.map((c) => c.reason).join(' ') }) : t('records.undone') });
              })
              .catch((error: Error) => toast({ message: error.message, tone: 'danger' })),
        });
        return result;
      } catch (caught) {
        const error = caught instanceof ToolCallError ? caught : new ToolCallError({ code: 'internal', message: String(caught) });
        if (!(await options.onError?.(error))) toast({ message: error.message, tone: 'danger' });
        return null;
      }
    },
  };
}

export function useChange() {
  const { api, run } = useShownChange();
  return <N extends ToolName>(options: { tool: N; input: ToolInput<N> } & ChangeShow<ToolOutput<N>>): Promise<ToolOutput<N> | null> => run(() => api.change(options.tool, options.input), options);
}

export function useNamedChange() {
  const { api, run } = useShownChange();
  return <T,>(options: { tool: string; input: object } & ChangeShow<T>): Promise<T | null> => run(() => api.changeNamed<T>(options.tool, options.input), options);
}

export function TagsCard({ row, onChanged }: { row: RecordRow; onChanged: (tags: TagRef[] | null) => void }) {
  const { t } = useApp();
  const change = useChange();
  const [text, setText] = useState('');

  const run = (tool: 'records.tags.add' | 'records.tags.remove', name: string) =>
    change({
      tool,
      input: { recordId: row.id, tags: [name] },
      done: tool === 'records.tags.add' ? t('records.tags.added', { tag: name }) : t('records.tags.removed', { tag: name }),
      after: (result) => onChanged(result ? result.tags : null),
    });

  return (
    <Card title={t('records.field.tags')} data-testid="tags-card">
      <div className="flex flex-col gap-2 p-3">
        {row.tags.length ? (
          <div className="flex flex-wrap gap-1">
            {row.tags.map((tag) => (
              <Tag key={tag.id} colour={tag.color} removeLabel={t('records.tags.remove', { tag: tag.name })} onRemove={() => void run('records.tags.remove', tag.name)}>
                {tag.name}
              </Tag>
            ))}
          </div>
        ) : (
          <p className="text-small text-text-muted">{t('records.tags.none')}</p>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const name = text.trim();
            if (!name) return;
            setText('');
            void run('records.tags.add', name);
          }}
        >
          <Input aria-label={t('records.tags.add')} placeholder={t('records.tags.add')} value={text} onChange={(e) => setText(e.target.value)} data-testid="tag-input" />
        </form>
      </div>
    </Card>
  );
}

export function PeopleCard({ row, owner = true, assignMe = true, onChanged }: { row: RecordRow; owner?: boolean; assignMe?: boolean; onChanged: () => void }) {
  const { t, format } = useApp();
  const api = useApi();
  const change = useChange();
  const me = api.session.userId;
  const owned = row.ownerId === me;
  const following = row.followerIds.includes(me);

  return (
    <Card title={owner ? t('records.people.title') : t('records.field.followers')} data-testid="people-card">
      <div className="flex flex-col gap-2 p-3">
        <dl className="flex flex-col gap-2">
          <div className={owner ? 'flex items-center justify-between gap-2' : 'hidden'}>
            <dt className="text-small text-text-muted">{t('records.field.owner')}</dt>
            <dd className="flex min-w-0 items-center gap-2 text-body text-text" data-testid="owner">
              {row.ownerId ? (
                <>
                  {owned ? <Avatar size={22} name={api.session.userName} /> : <Icon icon={UserRound} size="sm" className="text-text-muted" />}
                  <span className="truncate">
                    <PersonName userId={row.ownerId} />
                  </span>
                </>
              ) : (
                <span className="text-text-muted">{t('records.owner.none')}</span>
              )}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-small text-text-muted">{t('records.field.followers')}</dt>
            <dd className="text-body text-text">
              {row.followerIds.length ? (
                <span>
                  {following && row.followerIds.length === 1 ? t('records.followers.you') : following ? t('records.followers.youAnd', { count: format.number(row.followerIds.length - 1) }) : t('records.followers.count', { count: format.number(row.followerIds.length) })}
                </span>
              ) : (
                <span className="text-text-muted">{t('records.followers.none')}</span>
              )}
            </dd>
          </div>
        </dl>
        <div className="flex flex-wrap gap-1 pt-1">
          <Button
            size="sm"
            className={owner && assignMe ? undefined : 'hidden'}
            onClick={() =>
              void change({
                tool: 'records.owner.set',
                input: { recordId: row.id, ownerId: owned ? null : me },
                done: owned ? t('records.owner.cleared') : t('records.owner.assigned'),
                after: onChanged,
              })
            }
          >
            {owned ? t('records.owner.clear') : t('records.owner.assignMe')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void change({
                tool: following ? 'records.followers.remove' : 'records.followers.add',
                input: { recordId: row.id, userIds: [me] },
                done: following ? t('records.followers.stopped') : t('records.followers.started'),
                after: onChanged,
              })
            }
          >
            {following ? t('records.followers.unfollow') : t('records.followers.follow')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result.replace(/^data:[^,]*,/, '') : '');
    reader.onerror = () => reject(reader.error ?? new Error('read'));
    reader.readAsDataURL(file);
  });
}

function sizeText(bytes: number, number: (n: number) => string, t: ReturnType<typeof useApp>['t']): string {
  if (bytes >= 1024 * 1024) return t('records.files.mb', { size: number(Math.round((bytes / 1024 / 1024) * 10) / 10) });
  if (bytes >= 1024) return t('records.files.kb', { size: number(Math.round(bytes / 1024)) });
  return t('records.files.bytes', { size: number(bytes) });
}

export function FilesCard({ recordId }: { recordId: string }) {
  const { t, format } = useApp();
  const api = useApi();
  const change = useChange();
  const files = useToolQuery('records.files.list', { recordId });
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [folderId, setFolderId] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ id: string | null; name: string } | null>(null);
  const refresh = () => api.cache.invalidate('records.files.list');
  const folders = files.data?.folders ?? [];
  const open = folders.find((f) => f.id === folderId) ?? null;
  const at = open ? open.id : null;
  const path = folderPath(folders, at);

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setProblem(null);
    try {
      const contentBase64 = await readBase64(file);
      await change({
        tool: 'records.files.upload',
        input: { recordId, name: file.name, contentType: file.type || 'application/octet-stream', contentBase64, ...(at ? { folderId: at } : {}) },
        done: t('records.files.uploaded', { name: file.name }),
        after: refresh,
      });
    } catch (error) {
      setProblem((error as Error).message);
    }
  };

  const openFile = async (file: RecordFile) => {
    try {
      const link = await api.call('records.files.link', { fileId: file.id });
      window.open(link.url, '_blank', 'noopener');
    } catch (error) {
      setProblem((error as Error).message);
    }
  };

  const saveName = async () => {
    if (!naming || !naming.name.trim()) return;
    const name = naming.name.trim();
    const done = await change({
      tool: naming.id ? 'records.files.folders.update' : 'records.files.folders.create',
      input: naming.id ? { id: naming.id, name } : { recordId, name, ...(at ? { parentId: at } : {}) },
      done: naming.id ? t('records.files.folderRenamed', { name }) : t('records.files.folderMade', { name }),
      after: refresh,
    });
    if (done) setNaming(null);
  };

  const subfolders = folders.filter((f) => f.parentId === at);
  const live = files.data?.files.filter((f) => f.deletedAt === null && f.folderId === at) ?? [];
  return (
    <Card
      title={t('records.files.title')}
      data-testid="files-card"
      actions={
        <>
          <input ref={input} type="file" className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => void upload(e)} />
          <Button size="sm" variant="ghost" onClick={() => setNaming({ id: null, name: '' })} data-testid="files-new-folder">
            <Icon icon={FolderPlus} size="sm" />
            <span className="max-2xl:sr-only">{t('records.files.newFolder')}</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={() => input.current?.click()}>
            <Icon icon={FileUp} size="sm" />
            {t('records.files.upload')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col p-1">
        {problem ? <Notice tone="danger" className="m-2" title={t('records.files.problem')} description={problem} /> : null}
        <div className="px-2 py-1 empty:hidden">
          <FolderPath path={path} top={t('records.files.top')} onOpen={setFolderId} testId="files-path" />
        </div>
        {naming ? (
          <div className="px-2 py-1">
            <FolderNameForm value={naming.name} onChange={(name) => setNaming({ ...naming, name })} onSave={() => void saveName()} onCancel={() => setNaming(null)} testId="files-folder" />
          </div>
        ) : null}
        {files.loading ? (
          <div className="p-2">
            <Skeleton className="w-1/2" />
          </div>
        ) : live.length === 0 && subfolders.length === 0 ? (
          <p className="px-2 py-2 text-small text-text-muted">{open ? t('records.files.emptyFolder') : t('records.files.none')}</p>
        ) : (
          <ul>
            {subfolders.map((folder) => (
              <li key={folder.id} className="group flex h-row items-center gap-2 rounded-sm px-2 hover:bg-hover" data-testid="files-folder" data-name={folder.name}>
                <FolderItem
                  folder={folder}
                  onOpen={() => setFolderId(folder.id)}
                  onRename={() => setNaming({ id: folder.id, name: folder.name })}
                  onDelete={() => void change({ tool: 'records.files.folders.delete', input: { id: folder.id }, done: t('records.files.folderDeleted', { name: folder.name }), after: refresh })}
                  deleteLabel={t('records.files.deleteFolder')}
                  testId="files-folder"
                />
              </li>
            ))}
            {live.map((file) => (
              <li key={file.id} className="group flex h-row items-center gap-2 rounded-sm px-2 hover:bg-hover" data-testid="files-file" data-name={file.name}>
                <Icon icon={Paperclip} size="sm" className="shrink-0 text-text-muted" />
                <button type="button" className="min-w-0 flex-1 truncate text-start text-body text-text hover:underline" onClick={() => void openFile(file)}>
                  {file.name}
                </button>
                <Mono className="text-mono-meta text-text-muted">{sizeText(file.size, format.number, t)}</Mono>
                <Button size="icon-sm" variant="ghost" aria-label={t('records.files.open', { name: file.name })} onClick={() => void openFile(file)}>
                  <Icon icon={Download} size="sm" />
                </Button>
                <MoveMenu
                  folders={folders}
                  at={at}
                  label={t('records.files.moveName', { name: file.name })}
                  top={t('records.files.toTop')}
                  onMove={(folderId) =>
                    void change({
                      tool: 'records.files.move',
                      input: { fileId: file.id, folderId },
                      done: folderId === null ? t('records.files.movedTop', { name: file.name }) : t('records.files.moved', { name: file.name, folder: folders.find((f) => f.id === folderId)?.name ?? '' }),
                      after: refresh,
                    })
                  }
                  testId="files-move"
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('records.files.delete', { name: file.name })}
                  onClick={() =>
                    void change({
                      tool: 'records.files.delete',
                      input: { fileId: file.id },
                      done: t('records.files.deleted', { name: file.name }),
                      after: refresh,
                    })
                  }
                >
                  <Icon icon={Trash2} size="sm" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

export function RecordLinkText({ kind, id, name, subAccountId }: { kind: string; id: string; name: string; subAccountId: string }) {
  const route = routeOfKind(kind);
  return route ? (
    <Link to={route} params={{ subAccountId, recordId: id }} className="truncate text-body-medium text-text hover:underline">
      {name}
    </Link>
  ) : (
    <span className="truncate text-body-medium text-text">{name}</span>
  );
}
