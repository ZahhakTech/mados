// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Avatar, type AvatarProps } from '@mados/ui';
import { useToolQuery } from '../api/api-context.tsx';

export function photoOf(row: Readonly<Record<string, unknown>> | null | undefined): string | null {
  const id = row?.['photoFileId'];
  return typeof id === 'string' && id !== '' ? id : null;
}

export function useFileLink(fileId: string | null): string | null {
  const link = useToolQuery('records.files.link', fileId === null ? null : { fileId });
  return fileId === null ? null : (link.data?.url ?? null);
}

export function RecordAvatar({ row, name, size }: { row: Readonly<Record<string, unknown>> | null | undefined; name: string; size: NonNullable<AvatarProps['size']> }) {
  const src = useFileLink(photoOf(row));
  return <Avatar name={name} size={size} src={src} />;
}
