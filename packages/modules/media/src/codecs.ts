// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import sharp, { type Sharp } from 'sharp';
import { bmpSize } from './detect.ts';

sharp.cache(false);

export interface Pixels {
  width: number;
  height: number;
  data: Buffer;
}

export class ImageError extends Error {}

interface Format {
  name: string;
  save(image: Sharp): Sharp;
}

const FORMATS: Readonly<Record<string, Format>> = {
  'image/png': { name: 'PNG', save: (image) => image.png() },
  'image/jpeg': { name: 'JPEG', save: (image) => image.flatten({ background: '#ffffff' }).jpeg({ quality: 90, chromaSubsampling: '4:4:4' }) },
  'image/gif': { name: 'GIF', save: (image) => image.gif() },
};

export const EDITABLE_TEXT = 'PNG, JPEG and GIF';

export function editable(contentType: string): boolean {
  return FORMATS[contentType] !== undefined;
}

function formatOf(contentType: string): Format {
  const format = FORMATS[contentType];
  if (!format) throw new ImageError(`The editor cannot open ${contentType} images.`);
  return format;
}

export function fromPixels(image: Pixels): Sharp {
  return sharp(image.data, { raw: { width: image.width, height: image.height, channels: 4 } });
}

export async function toPixels(image: Sharp): Promise<Pixels> {
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data };
}

export async function decode(contentType: string, bytes: Buffer, maxPixels: number): Promise<Pixels> {
  const format = formatOf(contentType);
  try {
    return await toPixels(sharp(bytes, { limitInputPixels: maxPixels, failOn: 'error', autoOrient: true }));
  } catch (error) {
    if (error instanceof Error && /pixel limit/i.test(error.message)) {
      throw new ImageError(`This image is too large to edit here (at most ${Math.round(maxPixels / 1_000_000)} million pixels).`);
    }
    throw new ImageError(`This ${format.name} is damaged and cannot be read.`);
  }
}

export async function encode(contentType: string, image: Pixels): Promise<Buffer> {
  return formatOf(contentType).save(fromPixels(image)).toBuffer();
}

export async function imageSize(bytes: Buffer, contentType: string): Promise<{ width: number; height: number } | null> {
  if (contentType === 'image/bmp') return bmpSize(bytes);
  try {
    const { autoOrient } = await sharp(bytes, { limitInputPixels: false }).metadata();
    return autoOrient.width > 0 && autoOrient.height > 0 ? { width: autoOrient.width, height: autoOrient.height } : null;
  } catch {
    return null;
  }
}
