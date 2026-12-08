// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as M from '../contracts/media.ts';
import type { Out } from '../contracts/shared.ts';
import { OWNER, done, open, rest } from '../_support/steps.ts';
import { LOGO, PNG_SIGNATURE, b64, png, pngSize } from '../../tests/src/images.ts';
import { addressOf, c, firstPage, heading, open as openPage, publish, savePage, section, siteWith, web } from '../_support/sites.ts';

export { M, LOGO, b64, png, pngSize };
export type MediaFile = Out<typeof M.MediaUpload>;

export const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'ascii'), Buffer.from([0, 0, 0, 0]), Buffer.from('mp42isom', 'ascii'),
  Buffer.from([0, 0, 0, 8]), Buffer.from('free', 'ascii'),
]);
export const MP3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(64)]);
export const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
export const PROGRAM = (() => {
  const bytes = Buffer.alloc(256);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80, 'ascii');
  return bytes;
})();
export function tooBigImage(): string {
  const bytes = Buffer.alloc(M.MEDIA_SIZE_LIMITS.image + 1, 0x20);
  PNG_SIGNATURE.copy(bytes, 0);
  return b64(bytes);
}

export async function upload(
  expect: Expect,
  d: Driver,
  name: string,
  bytes: Buffer = LOGO,
  contentType = 'image/png',
  folderId?: string,
): Promise<MediaFile> {
  return done(expect, d, M.MediaUpload, { name, contentType, contentBase64: b64(bytes), ...(folderId ? { folderId } : {}) }, `uploading ${name}`);
}

export async function library(h: Harness, expect: Expect, options: { trash?: boolean; who?: string; subAccount?: string } = {}): Promise<MediaFile[]> {
  const d = rest(h, options.who ?? OWNER, options.subAccount ?? 'Acme');
  const out: MediaFile[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page: Out<typeof M.MediaSearch> = await done(expect, d, M.MediaSearch, { limit: 200, ...(cursor ? { cursor } : {}) }, 'searching the whole library');
    out.push(...page.files);
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  if (!options.trash) return out;
  const trash: MediaFile[] = [];
  cursor = undefined;
  for (;;) {
    const page: Out<typeof M.MediaList> = await done(expect, d, M.MediaList, { trash: true, limit: 200, ...(cursor ? { cursor } : {}) }, 'listing the trash');
    trash.push(...page.files);
    if (!page.cursor) return trash;
    cursor = page.cursor;
  }
}

export async function inFolder(h: Harness, expect: Expect, folderId: string | null, who = OWNER): Promise<MediaFile[]> {
  const d = rest(h, who);
  const out: MediaFile[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page: Out<typeof M.MediaList> = await done(expect, d, M.MediaList, { folderId, limit: 200, ...(cursor ? { cursor } : {}) }, 'listing a folder');
    out.push(...page.files);
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

export async function get(h: Harness, expect: Expect, id: string, who = OWNER) {
  return done(expect, rest(h, who), M.MediaGet, { id }, 'reading the file');
}

export async function fetchBytes(h: Harness, url: string): Promise<{ response: Response; bytes: Buffer }> {
  const response = await open(h, url);
  return { response, bytes: Buffer.from(await response.arrayBuffer()) };
}

export async function servesImage(h: Harness, expect: Expect, file: { publicUrl: string }, size: { width: number; height: number }, what: string): Promise<void> {
  const { response, bytes } = await fetchBytes(h, file.publicUrl);
  expect.equal(response.status, 200, `${what}: its address opens`);
  expect.equal(pngSize(bytes), size, `${what}: it serves the ${size.width} by ${size.height} image`);
}

export const PAGE_TOOLS = ['sites.projects.create', 'sites.projects.get', 'sites.pages.update', 'sites.projects.publish'] as const;

export async function onAcmeHome(h: Harness, expect: Expect, file: { publicUrl: string }): Promise<string> {
  const site = await siteWith(h, expect, 'Acme home', ['/']);
  await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading('Acme home'), c('image', { src: file.publicUrl, alt: 'Acme logo' }))]) });
  return addressOf(await publish(h, expect, site));
}

export async function pageShows(h: Harness, expect: Expect, address: string, file: { publicUrl: string }, size: { width: number; height: number }, what: string): Promise<void> {
  const shown = await openPage(h, address);
  expect.equal(shown.status, 200, `${what}: the page opens`);
  expect.ok(shown.body.includes(file.publicUrl), `${what}: the page places the image's address`);
  await servesImage(h, expect, file, size, what);
}

export async function daysPass(h: Harness, days: number): Promise<void> {
  if (!h.engine) throw new Error('the acceptance harness boots with the engine, whose clock moves');
  await h.engine.advance(days * 24 * 3_600_000);
}
