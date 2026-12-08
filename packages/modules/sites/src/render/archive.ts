// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { inflateRawSync } from 'node:zlib';

export const ARCHIVE_LIMITS = { entries: 2_000, entryBytes: 50 * 1024 * 1024, totalBytes: 200 * 1024 * 1024, ratio: 200 } as const;

export interface ArchiveEntry {
  name: string;
  method: number;
  encrypted: boolean;
  compressedSize: number;
  size: number;
  offset: number;
}

const big = (n: bigint) => (n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n));

export function readDirectory(bytes: Buffer): { entries: ArchiveEntry[] } | { problem: string } {
  const min = Math.max(0, bytes.length - 65_557);
  let end = -1;
  for (let i = bytes.length - 22; i >= min; i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end === -1) return { problem: 'it is not a zip archive' };
  let count = bytes.readUInt16LE(end + 10);
  let size = bytes.readUInt32LE(end + 12);
  let offset = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locator = end - 20;
    if (locator < 0 || bytes.readUInt32LE(locator) !== 0x07064b50) return { problem: 'its ZIP64 directory cannot be read' };
    const at = big(bytes.readBigUInt64LE(locator + 8));
    if (at + 56 > bytes.length || bytes.readUInt32LE(at) !== 0x06064b50) return { problem: 'its ZIP64 directory cannot be read' };
    count = big(bytes.readBigUInt64LE(at + 32));
    size = big(bytes.readBigUInt64LE(at + 40));
    offset = big(bytes.readBigUInt64LE(at + 48));
  }
  if (count > ARCHIVE_LIMITS.entries) return { problem: `it holds ${count} entries, more than the ${ARCHIVE_LIMITS.entries} a build unpacks` };
  if (offset + size > bytes.length) return { problem: 'its directory points outside the file' };
  const entries: ArchiveEntry[] = [];
  let at = offset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== 0x02014b50) return { problem: 'its directory is damaged' };
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    let compressedSize = bytes.readUInt32LE(at + 20);
    let entrySize = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    let local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = bytes.readUInt16LE(extra);
      const length = bytes.readUInt16LE(extra + 2);
      if (id === 0x0001) {
        let p = extra + 4;
        if (entrySize === 0xffffffff && p + 8 <= extra + 4 + length) {
          entrySize = big(bytes.readBigUInt64LE(p));
          p += 8;
        }
        if (compressedSize === 0xffffffff && p + 8 <= extra + 4 + length) {
          compressedSize = big(bytes.readBigUInt64LE(p));
          p += 8;
        }
        if (local === 0xffffffff && p + 8 <= extra + 4 + length) local = big(bytes.readBigUInt64LE(p));
      }
      extra += 4 + length;
    }
    entries.push({ name, method, encrypted: (flags & 1) === 1, compressedSize, size: entrySize, offset: local });
    at = extraEnd + commentLength;
  }
  return { entries };
}

function nameProblem(name: string): string | null {
  if (name.length === 0 || name.length > 300) return 'its name is empty or too long';
  if (name.includes('\0') || name.includes('\\')) return 'its name holds a backslash or a NUL';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return 'its name is an absolute path';
  if (name.split('/').some((part) => part === '..')) return 'its name climbs out of the project';
  return null;
}

export interface Unpacked {
  files: { path: string; bytes: Buffer }[];
  problems: string[];
}

export function unpackArchives(archives: readonly { path: string; bytes: Buffer }[]): Unpacked {
  const problems: string[] = [];
  const plans: { path: string; bytes: Buffer; entries: ArchiveEntry[] }[] = [];
  let total = 0;
  for (const archive of archives) {
    const read = readDirectory(archive.bytes);
    if ('problem' in read) {
      problems.push(`${archive.path} is refused: ${read.problem}.`);
      continue;
    }
    const seen = new Set<string>();
    let ok = true;
    for (const entry of read.entries) {
      const refuse = (why: string) => {
        problems.push(`${archive.path} is refused: the entry "${entry.name}" ${why}.`);
        ok = false;
      };
      const named = nameProblem(entry.name);
      if (named) refuse(named);
      else if (seen.has(entry.name.toLowerCase())) refuse('appears twice');
      seen.add(entry.name.toLowerCase());
      if (entry.encrypted) refuse('is encrypted');
      if (entry.method !== 0 && entry.method !== 8) refuse(`is packed with method ${entry.method}, which a build does not unpack`);
      if (entry.size > ARCHIVE_LIMITS.entryBytes) refuse(`declares ${Math.round(entry.size / 1024 / 1024)} MB unpacked, more than the ${ARCHIVE_LIMITS.entryBytes / 1024 / 1024} MB a build unpacks from one entry`);
      else if (entry.compressedSize > 0 && entry.size / entry.compressedSize > ARCHIVE_LIMITS.ratio) refuse('unpacks to far more than any real file packs from');
      total += entry.size;
    }
    if (ok) plans.push({ ...archive, entries: read.entries });
  }
  if (total > ARCHIVE_LIMITS.totalBytes) problems.push(`The archives declare ${Math.round(total / 1024 / 1024)} MB unpacked in all, more than the ${ARCHIVE_LIMITS.totalBytes / 1024 / 1024} MB a build unpacks.`);
  if (problems.length > 0) return { files: [], problems };
  const files: { path: string; bytes: Buffer }[] = [];
  for (const plan of plans) {
    const folder = plan.path.replace(/\.zip$/i, '');
    for (const entry of plan.entries) {
      if (entry.name.endsWith('/')) continue;
      const at = entry.offset;
      if (at + 30 > plan.bytes.length || plan.bytes.readUInt32LE(at) !== 0x04034b50) return { files: [], problems: [`${plan.path} is refused: the entry "${entry.name}" points at nothing.`] };
      const start = at + 30 + plan.bytes.readUInt16LE(at + 26) + plan.bytes.readUInt16LE(at + 28);
      const packed = plan.bytes.subarray(start, start + entry.compressedSize);
      let bytes: Buffer;
      try {
        bytes = entry.method === 0 ? Buffer.from(packed) : inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.size) });
      } catch {
        return { files: [], problems: [`${plan.path} is refused: the entry "${entry.name}" does not unpack to the size it declares.`] };
      }
      if (bytes.length !== entry.size) return { files: [], problems: [`${plan.path} is refused: the entry "${entry.name}" does not unpack to the size it declares.`] };
      files.push({ path: `${folder}/${entry.name}`, bytes });
    }
  }
  return { files, problems: [] };
}
