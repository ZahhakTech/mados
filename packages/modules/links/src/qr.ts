// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createRequire } from 'node:module';
import qrcode from 'qrcode-generator';
import sharp from 'sharp';
import type { Style } from './schemas.ts';

export const QR_FORMATS = ['png', 'svg', 'pdf'] as const;
export type QrFormat = (typeof QR_FORMATS)[number];

export const COLOUR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const MARGIN = 4;

export function qrSvg(text: string, style: Style, size = 512): string {
  const code = qrcode(0, style.logo ? 'H' : 'M');
  code.addData(text, 'Byte');
  code.make();
  const count = code.getModuleCount();
  const span = count + MARGIN * 2;
  let path = '';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) if (code.isDark(row, col)) path += `M${col + MARGIN} ${row + MARGIN}h1v1h-1z`;
  }
  const fg = COLOUR.test(style.foreground) ? style.foreground : '#000000';
  const bg = COLOUR.test(style.background) ? style.background : '#ffffff';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${span} ${span}" shape-rendering="crispEdges"><rect width="${span}" height="${span}" fill="${bg}"/><path d="${path}" fill="${fg}"/></svg>`;
}

interface PdfMake {
  setFonts(fonts: unknown): void;
  setUrlAccessPolicy(policy: (url: string) => boolean): void;
  setLocalAccessPolicy(policy: (path: string) => boolean): void;
  createPdf(definition: Record<string, unknown>): { getBuffer(): Promise<Buffer> };
}

let pdfmake: PdfMake | null = null;

function pdfMaker(): PdfMake {
  if (pdfmake) return pdfmake;
  const made = createRequire(import.meta.url)('pdfmake') as PdfMake;
  const fonts = { Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' } };
  const standard = new Set(Object.values(fonts.Helvetica));
  made.setFonts(fonts);
  made.setUrlAccessPolicy(() => false);
  made.setLocalAccessPolicy((path) => standard.has(path));
  pdfmake = made;
  return made;
}

export async function renderQr(text: string, style: Style, format: QrFormat): Promise<{ contentType: string; content: Buffer }> {
  const svg = qrSvg(text, style);
  if (format === 'svg') return { contentType: 'image/svg+xml', content: Buffer.from(svg, 'utf8') };
  if (format === 'png') return { contentType: 'image/png', content: await sharp(Buffer.from(svg, 'utf8')).png().toBuffer() };
  const pdf = await pdfMaker()
    .createPdf({ pageSize: 'A6', pageMargins: [24, 24, 24, 24], defaultStyle: { font: 'Helvetica' }, content: [{ svg, width: 250, alignment: 'center' }], info: { title: 'QR code', producer: 'pdfmake', creator: 'pdfmake' } })
    .getBuffer();
  return { contentType: 'application/pdf', content: pdf };
}
