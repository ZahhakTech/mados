// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Network } from '@mados/code-runtime';
import { Trouble, Unreached, fetchOnce } from './http.ts';

export const READ_PART = 16 * 1024 * 1024;
export const WHOLE_MAX = 2 * READ_PART;

export interface MediaFile {
  url: string;
  total: number;
  contentType: string;
  whole: Uint8Array | null;
}

export interface MediaReader {
  measure(url: string, what?: string): Promise<MediaFile>;
  part(file: MediaFile, from: number, to: number): Promise<Uint8Array>;
  into(file: MediaFile, target: Uint8Array, offset: number): Promise<void>;
  whole(url: string, max: number, what?: string): Promise<{ bytes: Uint8Array; contentType: string }>;
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

export function mediaReader(network: Network, options: { wholeMax?: number } = {}): MediaReader {
  const wholeMax = options.wholeMax ?? WHOLE_MAX;

  async function measure(url: string, what = "The video's address", cap = wholeMax): Promise<MediaFile> {
    let answer: Awaited<ReturnType<typeof fetchOnce>>;
    try {
      answer = await fetchOnce(network, { method: 'GET', url, headers: { range: 'bytes=0-0', accept: '*/*' }, maxBytes: Math.min(cap, wholeMax), timeoutMs: 120_000 });
    } catch (error) {
      if (error instanceof Unreached && /over the/i.test(error.message)) {
        if (cap < wholeMax) throw new Trouble('refused', `${what} holds a file larger than ${mb(cap)} MB.`);
        throw new Trouble('refused', `${what} sends the whole file at once rather than in parts, and it is larger than ${mb(wholeMax)} MB: put it in the media library, which serves it in parts, or use a host that does.`);
      }
      throw error;
    }
    const contentType = answer.headers.get('content-type') ?? 'application/octet-stream';
    if (answer.status === 206) {
      const total = Number(/\/(\d+)$/.exec(answer.headers.get('content-range') ?? '')?.[1]);
      if (!Number.isFinite(total) || total <= 0) throw new Trouble('refused', `${what} did not say how large the file is.`);
      return { url, total, contentType, whole: null };
    }
    if (answer.status === 200) {
      if (answer.bytes.length === 0) throw new Trouble('refused', `${what} answered with nothing.`);
      return { url, total: answer.bytes.length, contentType, whole: answer.bytes };
    }
    throw new Trouble(answer.status >= 500 ? 'unavailable' : 'refused', `${what} answered ${answer.status}.`);
  }

  async function part(file: MediaFile, from: number, to: number): Promise<Uint8Array> {
    if (file.whole !== null) return file.whole.subarray(from, to);
    const answer = await fetchOnce(network, { method: 'GET', url: file.url, headers: { range: `bytes=${from}-${to - 1}`, accept: '*/*' }, maxBytes: READ_PART + 1024, timeoutMs: 120_000 });
    if (answer.status !== 206 || answer.bytes.length !== to - from) throw new Trouble('unavailable', "The media's address did not send the part asked for.");
    return answer.bytes;
  }

  async function into(file: MediaFile, target: Uint8Array, offset: number): Promise<void> {
    if (offset < 0 || offset + file.total > target.length) throw new RangeError('The file does not fit where it is put.');
    for (let at = 0; at < file.total; at += READ_PART) target.set(await part(file, at, Math.min(file.total, at + READ_PART)), offset + at);
  }

  return {
    measure: (url, what) => measure(url, what),
    part,
    into,
    async whole(url, max, what = "The media's address") {
      const file = await measure(url, what, max);
      if (file.total > max) throw new Trouble('refused', `${what} holds a file larger than ${mb(max)} MB.`);
      if (file.whole !== null) return { bytes: file.whole, contentType: file.contentType };
      const bytes = new Uint8Array(file.total);
      await into(file, bytes, 0);
      return { bytes, contentType: file.contentType };
    },
  };
}
