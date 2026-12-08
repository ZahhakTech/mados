// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useState } from 'react';
import { useApi } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { errorOf, fileToBase64 } from '../common.tsx';
import { accepts, MEDIA_READS, type MediaFile } from './types.ts';

export interface UploadProgress {
  done: number;
  total: number;
  name: string;
}

const foldersOf = (file: File): string[] => (file.webkitRelativePath || file.name).split('/').slice(0, -1);

const isHidden = (file: File) => file.name.startsWith('.') || file.name === 'Thumbs.db' || file.name === 'desktop.ini';

export function useUpload({ accept, folderId, onUploaded }: { accept: string | undefined; folderId: string | null; onUploaded: (files: MediaFile[]) => void }) {
  const { t } = useApp();
  const api = useApi();
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [problems, setProblems] = useState<string[]>([]);

  const run = async (chosen: File[], asFolder: boolean) => {
    const wanted = chosen.filter((f) => !(asFolder && isHidden(f)));
    const fit = wanted.filter((f) => accepts(accept, { name: f.name, contentType: f.type || 'application/octet-stream' }));
    const refused: string[] = fit.length < wanted.length ? [t('money.media.wrongType')] : [];
    const made: MediaFile[] = [];
    const folders = new Map<string, string>();
    const folderFor = async (file: File): Promise<string | null> => {
      let parent = folderId;
      let path = '';
      for (const name of asFolder ? foldersOf(file) : []) {
        path = path ? `${path}/${name}` : name;
        let id = folders.get(path);
        if (id === undefined) {
          const { data } = await api.change('media.folders.create', { name, ...(parent ? { parentId: parent } : {}) });
          id = data.id;
          folders.set(path, id);
        }
        parent = id;
      }
      return parent;
    };
    for (const [i, f] of fit.entries()) {
      setProgress({ done: i, total: fit.length, name: f.name });
      try {
        const into = await folderFor(f);
        const { data } = await api.change('media.files.upload', { name: f.name, contentType: f.type || 'application/octet-stream', contentBase64: await fileToBase64(f), ...(into ? { folderId: into } : {}) });
        made.push(data);
      } catch (caught) {
        refused.push(t('money.media.uploadRefused', { name: f.name, reason: errorOf(caught).message }));
      }
    }
    setProgress(null);
    setProblems(refused);
    api.cache.invalidate(...MEDIA_READS);
    if (made.length) onUploaded(made);
  };

  return {
    progress,
    problems,
    clearProblems: () => setProblems([]),
    upload: (files: File[], asFolder = false) => void run(files, asFolder),
  };
}
