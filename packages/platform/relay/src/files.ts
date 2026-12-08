// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { RelayRefusal } from './connector.ts';
import { defineSeam } from './protocol.ts';

export interface StagedFile {
  id: string;
  uploadUrl: string;
  url: string;
  expiresAt: string;
}

export interface BackupEncryption {
  scheme: 'age-v1' | 'other';
  keyHint?: string;
}

export interface RelayBackup {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  encryption: BackupEncryption;
  createdAt: string;
}

export interface RelayFilesPort {
  stage(input: { name: string; contentType: string; bytes: number; sha256?: string; subAccountId?: string; seconds?: number }): Promise<StagedFile>;
  unstage(input: { id: string; sent?: boolean }): Promise<{ unstaged: true }>;
  backupStart(input: { name: string; bytes: number; sha256: string; encryption: BackupEncryption }): Promise<{ id: string; uploadUrl: string }>;
  backups(): Promise<RelayBackup[]>;
  backupFetch(input: { id: string }): Promise<{ url: string; expiresAt: string; bytes: number; sha256: string }>;
  backupDelete(input: { id: string }): Promise<{ deleted: true }>;
}

export const FILES_SEAM = defineSeam<RelayFilesPort>('relay.files', ['stage', 'unstage', 'backupStart', 'backups', 'backupFetch', 'backupDelete']);

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function put(fetch: (request: Request) => Promise<Response>, uploadUrl: string, bytes: Uint8Array): Promise<void> {
  const response = await fetch(new Request(uploadUrl, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from(bytes) }));
  if (response.status === 200) return;
  const said = ((await response.json().catch(() => null)) as { reason?: unknown } | null)?.reason;
  throw new Error(typeof said === 'string' ? said : `The relay answered ${response.status} to the file.`);
}

export async function stageFile(files: Pick<RelayFilesPort, 'stage'>, fetch: (request: Request) => Promise<Response>, file: { name: string; contentType: string; content: Uint8Array; subAccountId?: string; seconds?: number }): Promise<string> {
  const { content, ...declared } = file;
  const staged = await files.stage({ ...declared, bytes: content.byteLength, sha256: sha256(content) });
  await put(fetch, staged.uploadUrl, content);
  return staged.url;
}

export async function stageReleasable(files: Pick<RelayFilesPort, 'stage' | 'unstage'>, fetch: (request: Request) => Promise<Response>, file: { name: string; contentType: string; content: Uint8Array; subAccountId?: string; seconds?: number }): Promise<{ id: string; url: string }> {
  const { content, ...declared } = file;
  const staged = await files.stage({ ...declared, bytes: content.byteLength, sha256: sha256(content) });
  try {
    await put(fetch, staged.uploadUrl, content);
  } catch (error) {
    await files.unstage({ id: staged.id }).catch(() => undefined);
    throw error;
  }
  return { id: staged.id, url: staged.url };
}

export async function sendBackup(files: Pick<RelayFilesPort, 'backupStart'>, fetch: (request: Request) => Promise<Response>, backup: { name: string; content: Uint8Array; encryption: BackupEncryption }): Promise<string> {
  const started = await files.backupStart({ name: backup.name, bytes: backup.content.byteLength, sha256: sha256(backup.content), encryption: backup.encryption });
  await put(fetch, started.uploadUrl, backup.content);
  return started.id;
}

export const RELAY_FILES_PATH = '/files';
const FIFTEEN_MINUTES = 15 * 60_000;
const SERVED_TYPES = /^(image\/(?!svg)[a-z0-9.+-]+|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf|text\/(plain|vcard))$/;
const STAGED_HEADERS = { 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox', 'cache-control': 'private, max-age=300' } as const;

function looksUnencrypted(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 64)).toString('latin1');
  return head.startsWith('\x1f\x8b') || head.startsWith('PK\x03\x04') || head.startsWith('PGDMP') || /^--\s*\n--\s*PostgreSQL database (cluster )?dump/.test(head) || head.startsWith('SQLite format 3');
}

export interface StagedEntry {
  installId: string;
  name: string;
  contentType: string;
  content: Uint8Array;
  until: number;
  subAccountId?: string;
  released?: true;
}

export interface RelayFileStore {
  port(installId: string): RelayFilesPort;
  fetch(request: Request): Promise<Response | null>;
  readonly staged: ReadonlyMap<string, StagedEntry>;
  readonly kept: ReadonlyMap<string, { installId: string; backup: RelayBackup; content: Uint8Array }>;
}

const GB = 1024 * 1024 * 1024;
export const FILE_LIMITS = {
  instant: { stagedFileBytes: 32 * 1024 * 1024, stagedBytes: 5 * GB, stagedSeconds: 7 * 86_400, backupBytes: 50 * GB },
  approved: { stagedFileBytes: 32 * 1024 * 1024, stagedBytes: 5 * GB, stagedSeconds: 7 * 86_400, backupBytes: 1024 * GB },
} as const;
export type FileLevel = keyof typeof FILE_LIMITS;

export const FILE_COUNTS = {
  instant: { stagedFiles: 1_000, backups: 100 },
  approved: { stagedFiles: 1_000, backups: 1_000 },
} as const;

export function createFileStore(options: { url: () => string; now?: () => number; level?: (installId: string) => FileLevel; balance?: (installId: string) => number }): RelayFileStore {
  const now = options.now ?? Date.now;
  const levelOf = (installId: string): FileLevel => options.level?.(installId) ?? 'instant';
  const limits = (installId: string) => FILE_LIMITS[levelOf(installId)];
  const counts = (installId: string) => FILE_COUNTS[levelOf(installId)];
  const more = () => `ask the relay for a higher level at ${options.url().replace(/\/+$/, '')}/account`;
  const base = () => `${options.url().replace(/\/+$/, '')}${RELAY_FILES_PATH}`;
  const refusal = (reason: string, status: number, code?: string) => new RelayRefusal(status, reason, code);
  const sweep = () => {
    for (const [id, file] of staged) if (file.until < now()) staged.delete(id);
  };
  const waitingOf = (installId: string, kind: 'staged' | 'backup') => {
    let bytes = 0;
    let files = 0;
    for (const [address, waiting] of uploads) {
      if (waiting.until < now()) uploads.delete(address);
      else if (waiting.installId === installId && waiting.kind === kind) {
        bytes += waiting.bytes;
        files++;
      }
    }
    return { bytes, files };
  };
  const paid = (installId: string) => options.balance === undefined || options.balance(installId) > 0;
  type Waiting = { installId: string; id: string; bytes: number; sha256?: string; until: number } & ({ kind: 'staged'; name: string; contentType: string; seconds: number; subAccountId?: string } | { kind: 'backup'; name: string; encryption: BackupEncryption });
  const uploads = new Map<string, Waiting>();
  const downloads = new Map<string, { id: string; until: number }>();
  const staged = new Map<string, StagedEntry>();
  const kept = new Map<string, { installId: string; backup: RelayBackup; content: Uint8Array }>();
  const token = () => randomBytes(18).toString('base64url');
  const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

  return {
    staged,
    kept,
    port: (installId) => ({
      stage(input) {
        if (!Number.isInteger(input.bytes) || input.bytes <= 0) return Promise.reject(refusal('A staged file declares its size in bytes.', 400));
        sweep();
        const held = limits(installId);
        if (input.bytes > held.stagedFileBytes) return Promise.reject(refusal(`A file of ${input.bytes} bytes is larger than this install may stage (${held.stagedFileBytes}): ${more()}.`, 403));
        const mine = [...staged.values()].filter((f) => f.installId === installId && f.released !== true);
        const waiting = waitingOf(installId, 'staged');
        const inUse = mine.reduce((all, f) => all + f.content.byteLength, 0) + waiting.bytes;
        if (inUse + input.bytes > held.stagedBytes) return Promise.reject(refusal(`This install has ${inUse} bytes staged, and this file would pass the ${held.stagedBytes} it may stage at once: wait for staged files to end, or ${more()}.`, 403));
        const most = counts(installId).stagedFiles;
        if (mine.length + waiting.files >= most) return Promise.reject(refusal(`This install has ${mine.length + waiting.files} files staged, the most it may stage at once (${most}): wait for staged files to end, or ${more()}.`, 403, 'limit'));
        if (!paid(installId)) return Promise.reject(refusal("This install's balance at the relay cannot cover it: top it up at the relay.", 402, 'balance'));
        const id = `f_${token()}`;
        const seconds = Math.min(Math.max(input.seconds ?? 3_600, 60), held.stagedSeconds);
        const upload = token();
        uploads.set(upload, { kind: 'staged', installId, id, name: input.name, contentType: input.contentType, bytes: input.bytes, seconds, until: now() + FIFTEEN_MINUTES, ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }), ...(input.subAccountId === undefined ? {} : { subAccountId: input.subAccountId }) });
        return Promise.resolve({ id, uploadUrl: `${base()}/upload/${upload}`, url: `${base()}/${id}`, expiresAt: new Date(now() + seconds * 1000).toISOString() });
      },
      unstage({ id, sent }) {
        sweep();
        const file = staged.get(id);
        const declared = [...uploads].find(([, waiting]) => waiting.kind === 'staged' && waiting.id === id);
        if ((file && file.installId !== installId) || (declared && declared[1].installId !== installId)) return Promise.reject(refusal('This install has staged no such file here.', 404));
        if (declared) uploads.delete(declared[0]);
        if (file && sent === true) file.released = true;
        else if (file) staged.delete(id);
        return Promise.resolve({ unstaged: true as const });
      },
      backupStart(input) {
        const held = limits(installId);
        if (!Number.isInteger(input.bytes) || input.bytes <= 0) return Promise.reject(refusal('A backup declares its size in bytes.', 400));
        const mine = [...kept.values()].filter((b) => b.installId === installId);
        const waiting = waitingOf(installId, 'backup');
        const inUse = mine.reduce((all, b) => all + b.backup.bytes, 0) + waiting.bytes;
        if (inUse + input.bytes > held.backupBytes) return Promise.reject(refusal(`This install keeps ${inUse} bytes of backups, and this one would pass the ${held.backupBytes} it may keep: delete a backup it no longer needs, or ${more()}.`, 403));
        const most = counts(installId).backups;
        if (mine.length + waiting.files >= most) return Promise.reject(refusal(`This install keeps ${mine.length + waiting.files} backups, the most it may keep (${most}): delete a backup it no longer needs, or ${more()}.`, 403, 'limit'));
        if (!paid(installId)) return Promise.reject(refusal("This install's balance at the relay cannot cover it: top it up at the relay.", 402, 'balance'));
        const id = `b_${token()}`;
        const upload = token();
        uploads.set(upload, { kind: 'backup', installId, id, name: input.name, bytes: input.bytes, sha256: input.sha256, encryption: input.encryption, until: now() + FIFTEEN_MINUTES });
        return Promise.resolve({ id, uploadUrl: `${base()}/upload/${upload}` });
      },
      backups: () => Promise.resolve([...kept.values()].filter((b) => b.installId === installId).map((b) => b.backup)),
      backupFetch({ id }) {
        const found = kept.get(id);
        if (!found || found.installId !== installId) return Promise.reject(refusal('This install keeps no such backup here.', 404));
        const download = token();
        downloads.set(download, { id, until: now() + FIFTEEN_MINUTES });
        return Promise.resolve({ url: `${base()}/backup/${download}`, expiresAt: new Date(now() + FIFTEEN_MINUTES).toISOString(), bytes: found.backup.bytes, sha256: found.backup.sha256 });
      },
      backupDelete({ id }) {
        if (kept.get(id)?.installId === installId) kept.delete(id);
        return Promise.resolve({ deleted: true as const });
      },
    }),
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const at = pathname.lastIndexOf(`${RELAY_FILES_PATH}/`);
      if (at < 0) return null;
      const [first, second] = pathname.slice(at + RELAY_FILES_PATH.length + 1).split('/');
      if (request.method === 'PUT' && first === 'upload' && second !== undefined) {
        const waiting = uploads.get(second);
        uploads.delete(second);
        if (!waiting || waiting.until < now()) return answer({ reason: 'This is not an address the relay gave, or it was used or is more than 15 minutes old.' }, 404);
        const content = new Uint8Array(await request.arrayBuffer());
        if (content.byteLength > waiting.bytes) return answer({ reason: 'More bytes arrived than were declared.' }, 413);
        if (content.byteLength < waiting.bytes) return answer({ reason: 'Fewer bytes arrived than were declared.' }, 400);
        const digest = sha256(content);
        if (waiting.sha256 !== undefined && waiting.sha256 !== digest) return answer({ reason: 'The bytes are not those declared: their SHA-256 differs.' }, 400);
        if (waiting.kind === 'staged') {
          staged.set(waiting.id, { installId: waiting.installId, name: waiting.name, contentType: waiting.contentType, content, until: now() + waiting.seconds * 1000, ...(waiting.subAccountId === undefined ? {} : { subAccountId: waiting.subAccountId }) });
        } else {
          const isAge = Buffer.from(content.subarray(0, 21)).toString('latin1') === 'age-encryption.org/v1';
          if (waiting.encryption.scheme === 'age-v1' ? !isAge : looksUnencrypted(content)) return answer({ reason: 'A backup is encrypted before it is sent, and this one is not: nothing was kept.' }, 400);
          kept.set(waiting.id, { installId: waiting.installId, content, backup: { id: waiting.id, name: waiting.name, bytes: content.byteLength, sha256: digest, encryption: waiting.encryption, createdAt: new Date(now()).toISOString() } });
        }
        return answer({ id: waiting.id, bytes: content.byteLength, sha256: digest });
      }
      if (request.method !== 'GET' || first === undefined) return null;
      if (first === 'backup' && second !== undefined) {
        const asked = downloads.get(second);
        const found = asked && asked.until >= now() ? kept.get(asked.id) : undefined;
        if (!found) return answer({ reason: 'This is not an address the relay gave, or it is more than 15 minutes old.' }, 404);
        return new Response(Buffer.from(found.content), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
      }
      const file = staged.get(first);
      if (file && file.until < now()) staged.delete(first);
      if (!file || file.until < now()) return answer({ reason: 'No such file, or its time is up.' }, 404);
      const shown = SERVED_TYPES.test(file.contentType.toLowerCase());
      return new Response(Buffer.from(file.content), {
        headers: { ...STAGED_HEADERS, 'content-type': shown ? file.contentType : 'application/octet-stream', ...(shown ? {} : { 'content-disposition': 'attachment' }) },
      });
    },
  };
}
