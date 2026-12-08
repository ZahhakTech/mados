// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  Badge,
  Button,
  Checkbox,
  cn,
  Icon,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@mados/ui';
import { Copy, Download, EllipsisVertical, File, FileText, Film, Folder, FolderInput, Image as ImageIcon, Info, Music, Pencil, Play, RotateCcw, Trash2, WandSparkles } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';
import { useApp } from '../../app-context.tsx';
import { EDITABLE, extensionOf, type MediaFile, type MediaFolder, type MediaKind, type SortKey } from './types.ts';

export const KIND_ICONS: Record<MediaKind, typeof File> = { image: ImageIcon, video: Film, audio: Music, document: FileText, other: File };

export const GRID = 'grid grid-cols-2 gap-4 @lg:grid-cols-3 @3xl:grid-cols-4 @5xl:grid-cols-5 @7xl:grid-cols-6';

export interface Pointer {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}

const pointerOf = (e: MouseEvent): Pointer => ({ shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey });

export function Preview({ file, small = false }: { file: MediaFile; small?: boolean }) {
  if (file.thumbnail) return <img src={file.thumbnail.url} alt="" loading="lazy" draggable={false} className="size-full object-cover" />;
  if (file.kind === 'video' && !file.deletedAt && !small) {
    return (
      <span className="relative block size-full">
        <video src={`${file.publicUrl}#t=0.1`} muted playsInline preload="metadata" aria-hidden tabIndex={-1} className="size-full object-cover" />
        <span className="absolute inset-0 flex items-center justify-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-sidebar/80 text-sidebar-selected-text shadow-xs">
            <Icon icon={Play} size="sm" strong className="translate-x-px rtl:-scale-x-100" />
          </span>
        </span>
      </span>
    );
  }
  return (
    <span className={cn('flex size-full flex-col items-center justify-center text-text-muted', small ? 'gap-0' : 'gap-2')}>
      <Icon icon={KIND_ICONS[file.kind]} size={small ? 'sm' : 'md'} className={small ? undefined : 'size-icon-lg'} />
      {small ? null : <span className="font-mono text-mono-small">{extensionOf(file)}</span>}
    </span>
  );
}

export function FolderChip({ folder, onOpen, menu }: { folder: MediaFolder; onOpen: () => void; menu: ReactNode }) {
  const { t } = useApp();
  return (
    <li className="group relative" data-testid={`media-folder-${folder.name}`}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={t('money.media.openFolder', { name: folder.name })}
        className={cn('flex h-control-lg w-full items-center gap-2 rounded-md bg-chip ps-3 text-start text-body-medium text-text transition-colors hover:bg-border', menu ? 'pe-10' : 'pe-3')}
      >
        <Icon icon={Folder} size="sm" className="shrink-0 text-text-muted" />
        <span className="truncate">{folder.name}</span>
      </button>
      {menu ? <span className="absolute end-1 top-1/2 -translate-y-1/2">{menu}</span> : null}
    </li>
  );
}

export interface TileProps {
  file: MediaFile;
  chosen: boolean;
  selecting: boolean;
  picking: boolean;
  label: string;
  meta: ReactNode;
  onActivate: (pointer: Pointer) => void;
  onDoubleActivate?: () => void;
  onToggle: (pointer: Pointer) => void;
  menu: ReactNode;
}

export function FileTile({ file, chosen, selecting, picking, label, meta, onActivate, onDoubleActivate, onToggle, menu }: TileProps) {
  const { t } = useApp();
  return (
    <li className="group relative flex min-w-0 flex-col gap-2" data-testid={`media-file-${file.name}`}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={picking || selecting ? chosen : undefined}
        onClick={(e) => onActivate(pointerOf(e))}
        onDoubleClick={onDoubleActivate}
        className={cn(
          'relative aspect-square w-full overflow-hidden rounded-md bg-chip transition-shadow',
          chosen ? 'ring-2 ring-accent' : 'ring-1 ring-border hover:ring-border-strong',
        )}
      >
        <Preview file={file} />
        {chosen ? <span className="pointer-events-none absolute inset-0 bg-accent/10" aria-hidden /> : null}
      </button>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-body-medium text-text" title={file.name}>
          {file.name}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-text-muted">{meta}</span>
      </div>
      {picking ? null : (
        <span className={cn('absolute start-2 top-2 flex rounded-sm bg-surface shadow-xs transition-opacity', chosen || selecting ? 'opacity-100' : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100')}>
          <Checkbox checked={chosen} onClick={(e) => (e.preventDefault(), onToggle(pointerOf(e)))} aria-label={t('money.media.select', { name: file.name })} />
        </span>
      )}
      {menu ? <span className="absolute end-2 top-2 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-data-[state=open]:opacity-100">{menu}</span> : null}
    </li>
  );
}

export function FileMeta({ file, size }: { file: MediaFile; size: (bytes: number) => string }) {
  const { t, format } = useApp();
  return (
    <>
      <span className="truncate font-mono text-mono-small">
        {file.purgeAt ? t('money.media.purges', { date: format.date(new Date(file.purgeAt)) }) : `${extensionOf(file)} · ${size(file.size)}`}
      </span>
      {file.version > 1 ? <Badge className="shrink-0">{t('money.media.versionN', { n: file.version })}</Badge> : null}
    </>
  );
}

export async function downloadFile(url: string, name: string): Promise<void> {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(String(answer.status));
  const href = URL.createObjectURL(await answer.blob());
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export interface FileActions {
  open: (file: MediaFile, edit?: boolean) => void;
  download: (files: MediaFile[]) => void;
  copyLink: (file: MediaFile) => void;
  move: (ids: string[]) => void;
  rename: (file: MediaFile) => void;
  remove: (ids: string[]) => void;
  restore: (ids: string[]) => void;
}

export function FileMenu({ file, actions, trigger = 'secondary' }: { file: MediaFile; actions: FileActions; trigger?: 'secondary' | 'ghost' }) {
  const { t } = useApp();
  const item = (icon: typeof File, label: string, onSelect: () => void, testId?: string, danger = false) => (
    <MenuItem onSelect={onSelect} data-testid={testId} className={danger ? 'text-danger' : undefined}>
      <Icon icon={icon} size="sm" className={danger ? undefined : 'text-text-muted'} />
      {label}
    </MenuItem>
  );
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <Button size="icon-sm" variant={trigger} aria-label={t('money.media.fileMenu', { name: file.name })} data-testid="media-file-menu">
          <Icon icon={EllipsisVertical} size="sm" />
        </Button>
      </MenuTrigger>
      <MenuContent className="min-w-48">
        {file.deletedAt ? (
          item(RotateCcw, t('money.media.restore'), () => actions.restore([file.id]), 'media-file-restore')
        ) : (
          <>
            {file.kind === 'image' && EDITABLE.has(file.contentType) ? item(WandSparkles, t('money.media.editImage'), () => actions.open(file, true), 'media-file-edit') : null}
            {item(Copy, t('money.media.copyLink'), () => actions.copyLink(file))}
            {item(FolderInput, t('money.media.moveTo'), () => actions.move([file.id]))}
            {item(Pencil, t('money.media.rename'), () => actions.rename(file), 'media-file-rename')}
            {item(Download, t('money.media.download'), () => actions.download([file]), 'media-file-download')}
            {item(Info, t('money.media.details'), () => actions.open(file))}
            <MenuSeparator />
            {item(Trash2, t('money.media.moveToTrash'), () => actions.remove([file.id]), 'media-file-delete', true)}
          </>
        )}
      </MenuContent>
    </Menu>
  );
}

export interface FileTableProps {
  files: MediaFile[];
  selected: ReadonlySet<string>;
  picking: boolean;
  trash: boolean;
  sort: SortKey;
  onSort: (sort: SortKey) => void;
  onToggleAll: (all: boolean) => void;
  onToggle: (file: MediaFile, index: number, pointer: Pointer) => void;
  onActivate: (file: MediaFile, index: number, pointer: Pointer) => void;
  labelOf: (file: MediaFile) => string;
  menuOf: (file: MediaFile) => ReactNode;
  size: (bytes: number) => string;
}

export function FileTable({ files, selected, picking, trash, sort, onSort, onToggleAll, onToggle, onActivate, labelOf, menuOf, size }: FileTableProps) {
  const { t, format } = useApp();
  const all = files.length > 0 && files.every((f) => selected.has(f.id));
  const some = files.some((f) => selected.has(f.id));
  const by = (asc: SortKey, desc: SortKey) => ({
    sort: sort === asc ? ('asc' as const) : sort === desc ? ('desc' as const) : ('none' as const),
    onSort: () => onSort(sort === asc ? desc : asc),
  });
  return (
    <div className="overflow-x-auto" data-testid="media-list">
      <Table aria-label={t('money.media.files')}>
        <TableHeader>
          <tr>
            <TableHead className="w-10">
              <Checkbox aria-label={t('money.media.selectPage')} checked={all ? true : some ? 'indeterminate' : false} onCheckedChange={(value) => onToggleAll(value === true)} />
            </TableHead>
            <TableHead {...by('nameAsc', 'nameDesc')}>{t('money.media.name')}</TableHead>
            {trash ? <TableHead className="w-48">{t('money.media.purgeColumn')}</TableHead> : <TableHead className="w-40" {...by('oldest', 'newest')}>{t('money.media.added')}</TableHead>}
            <TableHead className="w-32 text-end" {...by('smallest', 'largest')}>
              {t('money.media.size')}
            </TableHead>
            <TableHead className="w-36">{t('money.media.dimensionsColumn')}</TableHead>
            {picking ? null : (
              <TableHead className="w-14">
                <span className="sr-only">{t('money.media.actionsColumn')}</span>
              </TableHead>
            )}
          </tr>
        </TableHeader>
        <TableBody>
          {files.map((f, index) => {
            const chosen = selected.has(f.id);
            return (
              <TableRow key={f.id} selected={chosen} data-testid={`media-row-${f.name}`}>
                <TableCell className="w-10">
                  <Checkbox checked={chosen} onClick={(e) => (e.preventDefault(), onToggle(f, index, pointerOf(e)))} aria-label={t('money.media.select', { name: f.name })} />
                </TableCell>
                <TableCell className="max-w-0 py-1.5">
                  <button type="button" className="flex w-full min-w-0 items-center gap-3 text-start" aria-label={labelOf(f)} onClick={(e) => onActivate(f, index, pointerOf(e))}>
                    <span className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-chip">
                      <Preview file={f} small />
                    </span>
                    <span className="truncate text-body-medium text-text group-hover:underline">{f.name}</span>
                    {f.version > 1 ? <Badge className="shrink-0">{t('money.media.versionN', { n: f.version })}</Badge> : null}
                  </button>
                </TableCell>
                <TableCell className="font-mono text-mono text-text-secondary">{format.date(new Date(f.purgeAt ?? f.createdAt))}</TableCell>
                <TableCell className="text-end font-mono text-mono text-text-secondary">{size(f.size)}</TableCell>
                <TableCell className="font-mono text-mono text-text-secondary">{f.width && f.height ? t('money.media.dimensions', { w: f.width, h: f.height }) : <span className="text-text-muted">–</span>}</TableCell>
                {picking ? null : <TableCell className="w-14 text-center">{menuOf(f)}</TableCell>}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
