// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { link, open, readdir, readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { JournalStore } from './store.ts';

const OBJECT = 'object-';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function fileJournalStore({ directory, name }: { directory: string; name: string }): JournalStore {
  if (!isAbsolute(directory)) throw new Error('A recovery journal directory must be an absolute path.');
  const object = (key: string) => join(directory, OBJECT + encodeURIComponent(key));
  return {
    name,
    async putOnce(key, body) {
      const temporary = join(directory, '.pending-' + randomUUID());
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(body);
        await file.sync();
        try {
          await link(temporary, object(key));
        } catch (error) {
          if (!hasCode(error, 'EEXIST')) throw error;
        }
        const parent = await open(directory, 'r');
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      } finally {
        try {
          await file.close();
        } finally {
          await unlink(temporary);
        }
      }
    },
    async list(prefix) {
      const keys: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.startsWith(OBJECT)) continue;
        const key = decodeURIComponent(entry.name.slice(OBJECT.length));
        if (key.startsWith(prefix)) keys.push(key);
      }
      return keys.sort();
    },
    async get(key) {
      try {
        return await readFile(object(key), 'utf8');
      } catch (error) {
        if (hasCode(error, 'ENOENT')) return null;
        throw error;
      }
    },
  };
}
