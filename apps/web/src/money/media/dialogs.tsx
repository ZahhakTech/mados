// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Dialog, DialogContent, FieldRow, Icon, Input, Skeleton } from '@mados/ui';
import { ChevronRight, Folder, FolderOpen } from 'lucide-react';
import { useState } from 'react';
import { useToolQuery } from '../../api/api-context.tsx';
import type { ToolCallError } from '../../api/tools.ts';
import { useApp } from '../../app-context.tsx';
import { useAct } from '../common.tsx';
import { MEDIA_READS, sortFolders, type MediaFile, type MediaFolder } from './types.ts';

export type Naming = { kind: 'folder' } | { kind: 'rename'; file: MediaFile } | null;

export function NameDialog({ state, onClose, onSubmit }: { state: Naming; onClose: () => void; onSubmit: (name: string) => Promise<ToolCallError | null> }) {
  const { t } = useApp();
  const [name, setName] = useState('');
  const [error, setError] = useState<ToolCallError | null>(null);
  const [busy, setBusy] = useState(false);
  const [seen, setSeen] = useState<Naming>(null);
  if (state !== seen) {
    setSeen(state);
    setName(state?.kind === 'rename' ? state.file.name : '');
    setError(null);
  }
  return (
    <Dialog open={state !== null} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent title={state?.kind === 'rename' ? t('money.media.renameTitle') : t('money.media.newFolder')} closeLabel={t('shell.close')} data-testid="media-name-dialog">
        <form
          className="flex flex-col gap-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || busy) return;
            setBusy(true);
            void onSubmit(name.trim()).then((refused) => {
              setBusy(false);
              if (refused) setError(refused);
              else onClose();
            });
          }}
        >
          <FieldRow label={t('money.media.name')} htmlFor="media-name" error={error?.message ?? null}>
            <Input
              id="media-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onFocus={(e) => (state?.kind === 'rename' ? e.currentTarget.setSelectionRange(0, name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length) : undefined)}
            />
          </FieldRow>
          <div className="flex justify-end gap-2">
            <Button size="lg" onClick={onClose}>
              {t('records.cancel')}
            </Button>
            <Button size="lg" variant="primary" type="submit" disabled={!name.trim() || busy} data-testid="media-name-submit">
              {t('money.media.save')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function MoveDialog({ ids, from, onClose, onMoved }: { ids: string[] | null; from: MediaFolder[]; onClose: () => void; onMoved: () => void }) {
  const { t } = useApp();
  const act = useAct();
  const [at, setAt] = useState<MediaFolder[]>(from);
  const [seen, setSeen] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  if (ids !== seen) {
    setSeen(ids);
    setAt(from);
  }
  const here = at.at(-1) ?? null;
  const listed = useToolQuery('media.files.list', ids ? { folderId: here?.id ?? null, limit: 1 } : null);
  const folders = sortFolders(listed.data?.folders ?? [], 'nameAsc');
  const move = async () => {
    if (!ids) return;
    setBusy(true);
    const done = await act({ tool: 'media.files.move', input: { ids, folderId: here?.id ?? null }, done: () => t('money.media.moved', { count: ids.length }), refresh: MEDIA_READS });
    setBusy(false);
    if (done) {
      onMoved();
      onClose();
    }
  };
  return (
    <Dialog open={ids !== null} onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent title={t('money.media.moveTitle', { count: ids?.length ?? 0 })} closeLabel={t('shell.close')} data-testid="media-move-dialog">
        <div className="flex flex-col gap-4">
          <nav className="flex min-w-0 flex-wrap items-center gap-1 text-body" aria-label={t('money.media.folders')}>
            <button type="button" className="rounded-sm px-1 text-text-secondary hover:text-text" onClick={() => setAt([])}>
              {t('money.media.all')}
            </button>
            {at.map((p, i) => (
              <span key={p.id} className="flex min-w-0 items-center gap-1">
                <Icon icon={ChevronRight} size="xs" className="text-text-muted rtl:-scale-x-100" />
                <button type="button" className="truncate rounded-sm px-1 text-text-secondary hover:text-text aria-[current=page]:text-text" aria-current={i === at.length - 1 ? 'page' : undefined} onClick={() => setAt(at.slice(0, i + 1))}>
                  {p.name}
                </button>
              </span>
            ))}
          </nav>
          <ul className="flex max-h-72 min-h-36 flex-col overflow-y-auto rounded-md border border-border" aria-label={t('money.media.folders')}>
            {listed.data === undefined ? (
              <li className="flex flex-col gap-2 p-3">
                <Skeleton className="h-5 w-40" />
                <Skeleton className="h-5 w-32" />
              </li>
            ) : folders.length === 0 ? (
              <li className="flex flex-1 items-center justify-center gap-2 p-4 text-body text-text-muted">
                <Icon icon={FolderOpen} size="sm" />
                {t('money.media.noFoldersHere')}
              </li>
            ) : (
              folders.map((f) => (
                <li key={f.id} className="border-b border-border last:border-b-0">
                  <button type="button" className="flex h-control-lg w-full items-center gap-3 px-3 text-start text-body text-text hover:bg-hover" onClick={() => setAt([...at, f])} aria-label={t('money.media.openFolder', { name: f.name })}>
                    <Icon icon={Folder} size="sm" className="text-text-muted" />
                    <span className="min-w-0 flex-1 truncate">{f.name}</span>
                    <Icon icon={ChevronRight} size="sm" className="text-text-muted rtl:-scale-x-100" />
                  </button>
                </li>
              ))
            )}
          </ul>
          <div className="flex items-center justify-end gap-2">
            <Button size="lg" onClick={onClose}>
              {t('records.cancel')}
            </Button>
            <Button size="lg" variant="primary" disabled={busy} onClick={() => void move()} data-testid="media-move-submit">
              {here ? t('money.media.moveInto', { folder: here.name }) : t('money.media.moveToTop')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
