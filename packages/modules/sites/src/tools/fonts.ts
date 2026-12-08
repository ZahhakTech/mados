// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { createRequire } from 'node:module';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { MAX_ASSET_BYTES, STYLE_FILE, stylesOf, writeJson, type Files } from '../format.ts';
import { refuse, saveFiles } from '../save.ts';
import { MODULE, requireProject } from '../store.ts';

interface Fontkit {
  create: (buffer: Buffer) => { numGlyphs?: number; unitsPerEm?: number } | { fonts: unknown[] };
}
const fontkit = createRequire(import.meta.url)('fontkit') as Fontkit;

export type FontFormat = 'woff2' | 'woff' | 'ttf' | 'otf';

const TINY_FONT =
  'AAEAAAACACAAAQAAaGVhZAAAAAAAAAAsAAAANm1heHAAAAAAAAAAZAAAACAAAQAAAAEAAAAAAABfDzz1AAAD6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export function fontFormatOf(bytes: Buffer): FontFormat | null {
  try {
    const font = fontkit.create(bytes);
    if ('fonts' in font || !((font.numGlyphs ?? 0) > 0) || !((font.unitsPerEm ?? 0) > 0)) return null;
  } catch {
    return null;
  }
  const signature = bytes.subarray(0, 4).toString('latin1');
  if (signature === 'wOF2') return 'woff2';
  if (signature === 'wOFF') return 'woff';
  if (signature === 'OTTO') return 'otf';
  if (signature === 'true' || bytes.readUInt32BE(0) === 0x00010000) return 'ttf';
  return null;
}

const slug = (family: string) =>
  family
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'font';

export function fontTools(deps: Deps): AnyTool[] {
  const upload = recordTool({
    name: 'sites.fonts.upload',
    title: 'Upload a font',
    description:
      'Uploads a font file (WOFF2, WOFF, TrueType or OpenType, read from its bytes, never from its name or type) as the project\'s own, as one version: tokens such as font.heading or font.body may then name its family, and every page loads it. A file that is not a font is refused and nothing is stored; uploading a family again replaces its file.',
    input: z.object({ projectId: Id, family: z.string().trim().min(1).max(64), fileName: z.string().max(255), contentType: z.string().max(255), contentBase64: z.string().max(MAX_ASSET_BYTES) }),
    output: z.object({ family: z.string(), url: z.string(), format: z.enum(['woff2', 'woff', 'ttf', 'otf']) }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, family: 'Acme Serif', fileName: 'acme-serif.ttf', contentType: 'font/ttf', contentBase64: TINY_FONT }],
    handler: async (input, context) => {
      if (!/^[A-Za-z0-9 _-]{1,64}$/.test(input.family)) refuse([{ path: 'family', message: 'A font family name uses letters, digits, spaces, hyphens and underscores, such as Acme Serif.' }]);
      const bytes = Buffer.from(input.contentBase64, 'base64');
      const format = bytes.length >= 12 ? fontFormatOf(bytes) : null;
      if (format === null) refuse([{ path: 'contentBase64', message: `${input.fileName || 'The file'} is not a valid font file: its bytes are not a WOFF2, WOFF, TrueType or OpenType font. Nothing was stored.` }]);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const styles = stylesOf(row.files);
      const asset = `assets/fonts/${slug(input.family)}.${format}`;
      const url = `/${asset}`;
      const files: Files = { ...row.files, [asset]: bytes.toString('base64') };
      const before = styles.fonts.find((f) => f.family.toLowerCase() === input.family.toLowerCase());
      const fonts = before ? styles.fonts.map((f) => (f === before ? { family: input.family, url } : f)) : [...styles.fonts, { family: input.family, url }];
      if (before && before.url !== url && before.url.startsWith('/assets/fonts/') && !fonts.some((f) => f.url === before.url)) delete files[before.url.slice(1)];
      if (fonts.length > 20) refuse([{ path: 'family', message: 'A project holds at most 20 fonts.' }]);
      files[STYLE_FILE] = writeJson({ ...styles, fonts });
      await saveFiles(context, db, place, row, files, now, { summary: `Uploaded the font ${input.family}` });
      return { family: input.family, url, format };
    },
  });
  return [upload];
}
