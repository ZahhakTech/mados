// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GoogleAuth } from 'google-auth-library';

export interface VideoStore {
  put(key: string, content: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  remove(prefix: string): Promise<void>;
}

export const videoPrefix = (subAccountId: string, videoId: string): string => `sub-accounts/${subAccountId}/videos/${videoId}/`;
export const streamPrefix = (subAccountId: string, videoId: string): string => `${videoPrefix(subAccountId, videoId)}hls/`;
export const sourceKey = (subAccountId: string, videoId: string): string => `${videoPrefix(subAccountId, videoId)}source`;
export const audioKey = (subAccountId: string, videoId: string): string => `${videoPrefix(subAccountId, videoId)}audio.m4a`;

export function memoryVideoStore(): VideoStore & { contentTypeOf(key: string): string | null; keys(): string[] } {
  const objects = new Map<string, { content: Buffer; contentType: string }>();
  return {
    put(key, content, contentType) {
      objects.set(key, { content: Buffer.from(content), contentType });
      return Promise.resolve();
    },
    get(key) {
      return Promise.resolve(objects.get(key)?.content ?? null);
    },
    remove(prefix) {
      for (const key of [...objects.keys()]) if (key.startsWith(prefix)) objects.delete(key);
      return Promise.resolve();
    },
    contentTypeOf(key) {
      return objects.get(key)?.contentType ?? null;
    },
    keys() {
      return [...objects.keys()];
    },
  };
}

export function gcsVideoStore(options: { bucket: string; auth?: GoogleAuth; fetch?: typeof fetch; timeoutMs?: number }): VideoStore {
  const auth = options.auth ?? new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] });
  const send = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 120_000;
  const bucket = encodeURIComponent(options.bucket);
  const headers = async (): Promise<Record<string, string>> => {
    const token = await auth.getAccessToken();
    if (!token) throw new Error('no access token for Cloud Storage');
    return { authorization: `Bearer ${token}` };
  };
  return {
    async put(key, content, contentType) {
      const response = await send(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { ...(await headers()), 'content-type': contentType },
        body: new Uint8Array(content),
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) throw new Error(`Cloud Storage refused ${key}: ${response.status}`);
    },
    async get(key) {
      const response = await send(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}?alt=media`, { headers: await headers(), signal: AbortSignal.timeout(timeout) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Cloud Storage refused ${key}: ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    async remove(prefix) {
      let pageToken: string | undefined;
      do {
        const list = await send(
          `https://storage.googleapis.com/storage/v1/b/${bucket}/o?prefix=${encodeURIComponent(prefix)}&fields=items(name),nextPageToken${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
          { headers: await headers(), signal: AbortSignal.timeout(timeout) },
        );
        if (!list.ok) throw new Error(`Cloud Storage refused to list ${prefix}: ${list.status}`);
        const page = (await list.json()) as { items?: { name: string }[]; nextPageToken?: string };
        for (const item of page.items ?? []) {
          const gone = await send(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(item.name)}`, { method: 'DELETE', headers: await headers(), signal: AbortSignal.timeout(timeout) });
          if (!gone.ok && gone.status !== 404) throw new Error(`Cloud Storage refused to delete ${item.name}: ${gone.status}`);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
    },
  };
}

function under(dir: string, key: string): string {
  const root = path.resolve(dir);
  const full = path.resolve(root, key);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) throw new Error(`the video key ${key} leaves the store's folder`);
  return full;
}

export function fileVideoStore(options: { dir: string }): VideoStore {
  return {
    async put(key, content) {
      const full = under(options.dir, key);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    },
    async get(key) {
      try {
        return await readFile(under(options.dir, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    async remove(prefix) {
      await rm(under(options.dir, prefix), { recursive: true, force: true });
    },
  };
}
