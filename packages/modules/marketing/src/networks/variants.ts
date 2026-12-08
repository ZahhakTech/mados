// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { Network } from '@mados/code-runtime';
import type { TenantDatabase } from '@mados/db';
import { addOwnedFile, type FilePut, type Place } from '@mados/record-core';
import type { TenantContext } from '@mados/tools';
import sharp from 'sharp';
import { Trouble } from './http.ts';
import { mediaReader } from './media.ts';

export const VARIANT_OWNER = 'social-image-variant';
const SYSTEM: TenantContext['principal'] = { kind: 'system', id: 'social-networks' };
const MAX_SOURCE_BYTES = 40 * 1024 * 1024;
const MAX_SIDE = 1440;

export interface FileLinkIssuer {
  issue(place: Place, fileId: string): { url: string; expiresAt: string };
}

export interface ImageVariants {
  jpeg(place: Place, url: string, options: { maxBytes: number; keep?: readonly string[] }): Promise<string>;
}

function uuidOf(text: string): string {
  const h = createHash('sha256').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function imageVariants(options: { network: Network; db: TenantDatabase; files: FilePut; links: FileLinkIssuer }): ImageVariants {
  const reader = mediaReader(options.network);
  const asSystem = (place: Place): TenantContext => ({ ...place, principal: SYSTEM, permissionVersion: 1 });

  return {
    async jpeg(place, url, { maxBytes, keep = [] }) {
      const source = await reader.whole(url, MAX_SOURCE_BYTES, "An image's address");
      let format: string | undefined;
      try {
        format = (await sharp(source.bytes, { limitInputPixels: 100_000_000 }).metadata()).format;
      } catch {
        throw new Trouble('refused', "An image of the post could not be read as a picture.");
      }
      if (format !== undefined && (format === 'jpeg' || keep.includes(format)) && source.bytes.length <= maxBytes) return url;
      const owner = uuidOf(`${place.subAccountId}:${url}`);
      return options.db.withTenantClient(asSystem(place), async (client) => {
        const known = await client.query<{ id: string }>(
          `SELECT id FROM owned_files WHERE sub_account_id = $1 AND account_id = $2 AND owner_kind = $3 AND owner_id = $4 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
          [place.subAccountId, place.accountId, VARIANT_OWNER, owner],
        );
        const reuse = known.rows[0]?.id;
        if (reuse !== undefined) return options.links.issue(place, reuse).url;
        let content: Buffer | null = null;
        try {
          for (const quality of [88, 78, 65]) {
            const encoded = await sharp(source.bytes, { limitInputPixels: 100_000_000, animated: false })
              .rotate()
              .flatten({ background: '#ffffff' })
              .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality, mozjpeg: true })
              .toBuffer();
            content = encoded;
            if (encoded.length <= maxBytes) break;
          }
        } catch {
          throw new Trouble('refused', `An image of the post (${format ?? 'unknown format'}) could not be turned into a JPEG.`);
        }
        if (content === null || content.length > maxBytes) throw new Trouble('refused', 'An image of the post is too large even as a JPEG.');
        const made = await addOwnedFile(client, place, options.files, { ownerKind: VARIANT_OWNER, ownerId: owner, name: 'image.jpg', contentType: 'image/jpeg', content, createdBy: { kind: 'system', id: 'social-networks' } });
        return options.links.issue(place, made.id).url;
      });
    },
  };
}
