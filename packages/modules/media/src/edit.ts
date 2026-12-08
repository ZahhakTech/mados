// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Sharp } from 'sharp';
import { fromPixels, toPixels, type Pixels } from './codecs.ts';

export type ImageOperation =
  | { op: 'crop'; x: number; y: number; width: number; height: number }
  | { op: 'resize'; width: number; height: number }
  | { op: 'rotate'; degrees: 90 | 180 | 270 }
  | { op: 'flip'; axis: 'horizontal' | 'vertical' }
  | { op: 'adjust'; brightness?: number | undefined; contrast?: number | undefined; saturation?: number | undefined }
  | { op: 'text'; text: string; x: number; y: number; size?: number | undefined; color?: string | undefined };

export class OperationError extends Error {
  readonly index: number;
  constructor(index: number, message: string) {
    super(message);
    this.index = index;
  }
}

function adjust(image: Sharp, brightness: number, contrast: number, saturation: number): Sharp {
  const c = contrast * 2.55;
  const factor = (259 * (c + 255)) / (255 * (259 - c));
  const offset = factor * (brightness * 2.55 - 128) + 128;
  const keep = 1 + saturation / 100;
  const grey = [0.299, 0.587, 0.114];
  const matrix = [0, 1, 2].map((row) => grey.map((weight, column) => (1 - keep) * weight + (row === column ? keep : 0)));
  return image.linear([factor, factor, factor, 1], [offset, offset, offset, 0]).recomb(matrix as [[number, number, number], [number, number, number], [number, number, number]]);
}

const GLYPHS: Readonly<Record<string, string>> = {
  A: '01110100011000111111100011000110001', B: '11110100011000111110100011000111110', C: '01110100011000010000100001000101110',
  D: '11110100011000110001100011000111110', E: '11111100001000011110100001000011111', F: '11111100001000011110100001000010000',
  G: '01110100011000010111100011000101111', H: '10001100011000111111100011000110001', I: '01110001000010000100001000010001110',
  J: '00111000100001000010000101001001100', K: '10001100101010011000101001001010001', L: '10000100001000010000100001000011111',
  M: '10001110111010110101100011000110001', N: '10001110011010110011100011000110001', O: '01110100011000110001100011000101110',
  P: '11110100011000111110100001000010000', Q: '01110100011000110001101011001001101', R: '11110100011000111110101001001010001',
  S: '01111100001000001110000010000111110', T: '11111001000010000100001000010000100', U: '10001100011000110001100011000101110',
  V: '10001100011000110001100010101000100', W: '10001100011000110101101011010101010', X: '10001100010101000100010101000110001',
  Y: '10001100010101000100001000010000100', Z: '11111000010001000100010001000011111', '0': '01110100011001110101110011000101110',
  '1': '00100011000010000100001000010001110', '2': '01110100010000100010001000100011111', '3': '11111000100010000010000011000101110',
  '4': '00010001100101010010111110001000010', '5': '11111100001111000001000011000101110', '6': '00110010001000011110100011000101110',
  '7': '11111000010001000100010000100001000', '8': '01110100011000101110100011000101110', '9': '01110100011000101111000010001001100',
  ' ': '00000000000000000000000000000000000', '.': '00000000000000000000000000110001100', ',': '00000000000000000000001100010001000',
  '!': '00100001000010000100001000000000100', '?': '01110100010000100010001000000000100', '-': '00000000000000011111000000000000000',
  ':': '00000011000110000000011000110000000', "'": '00100001000100000000000000000000000', '&': '01100100101010001000101011001001101',
  '@': '01110100010000101101101011010101110', '#': '01010010101111101010111110101001010', '/': '00000000010001000100010001000000000',
  '%': '11000110010001000100010001001100011', '+': '00000001000010011111001000010000000', '(': '00010001000100001000010000010000010',
  ')': '01000001000001000010000100010001000', '"': '01010010100101000000000000000000000', '$': '00100011111010001110001011111000100',
};
const BOX = '11111100011000110001100011000111111';

export function parseColour(value: string): [number, number, number] | null {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) return [short[1], short[2], short[3]].map((d) => parseInt(`${d}${d}`, 16)) as [number, number, number];
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  return long ? ([long[1], long[2], long[3]].map((d) => parseInt(d ?? '0', 16)) as [number, number, number]) : null;
}

async function text(image: Pixels, value: string, x: number, y: number, size: number, colour: [number, number, number]): Promise<Pixels> {
  const scale = Math.max(1, Math.round(size / 8));
  const columns = Math.ceil((image.width - x) / (6 * scale));
  const lines = value.split('\n').slice(0, Math.ceil((image.height - y) / (9 * scale))).map((line) => [...line].slice(0, columns));
  const width = lines.map((line) => line.length).reduce((m, v) => Math.max(m, v), 1) * 6;
  const height = lines.length * 9;
  const mask = Buffer.alloc(width * height * 4);
  lines.forEach((line, row) => {
    line.forEach((character, column) => {
      const glyph = GLYPHS[character.toUpperCase()] ?? BOX;
      for (let gy = 0; gy < 7; gy++) {
        for (let gx = 0; gx < 5; gx++) {
          if (glyph[gy * 5 + gx] !== '1') continue;
          mask.set([...colour, 255], ((row * 9 + gy) * width + column * 6 + gx) * 4);
        }
      }
    });
  });
  const overlay = await toPixels(
    fromPixels({ width, height, data: mask })
      .resize(width * scale, height * scale, { kernel: 'nearest' })
      .extract({ left: 0, top: 0, width: Math.min(width * scale, image.width - x), height: Math.min(height * scale, image.height - y) }),
  );
  return toPixels(fromPixels(image).composite([{ input: overlay.data, raw: { width: overlay.width, height: overlay.height, channels: 4 }, left: x, top: y }]));
}

export async function applyOperations(start: Pixels, operations: readonly ImageOperation[], maxPixels: number): Promise<Pixels> {
  let image = start;
  for (const [index, operation] of operations.entries()) {
    const outside = (what: string) => new OperationError(index, `${what} falls outside the image, which is ${image.width} by ${image.height} pixels at this step.`);
    const step = (change: (pixels: Sharp) => Sharp) => toPixels(change(fromPixels(image)));
    switch (operation.op) {
      case 'crop': {
        if (operation.x + operation.width > image.width || operation.y + operation.height > image.height) throw outside('The crop');
        const { x, y, width, height } = operation;
        image = await step((pixels) => pixels.extract({ left: x, top: y, width, height }));
        break;
      }
      case 'resize': {
        if (operation.width * operation.height > maxPixels) throw new OperationError(index, `The new size is too large (at most ${Math.round(maxPixels / 1_000_000)} million pixels).`);
        const { width, height } = operation;
        image = await step((pixels) => pixels.resize(width, height, { fit: 'fill' }));
        break;
      }
      case 'rotate': {
        const { degrees } = operation;
        image = await step((pixels) => pixels.rotate(degrees));
        break;
      }
      case 'flip': {
        const { axis } = operation;
        image = await step((pixels) => (axis === 'horizontal' ? pixels.flop() : pixels.flip()));
        break;
      }
      case 'adjust': {
        const values = [operation.brightness ?? 0, operation.contrast ?? 0, operation.saturation ?? 0];
        if (values.some((v) => v < -100 || v > 100)) throw new OperationError(index, 'Brightness, contrast and saturation each go from -100 to 100.');
        if (values.every((v) => v === 0)) throw new OperationError(index, 'This adjustment changes nothing: give a brightness, contrast or saturation other than 0.');
        image = await step((pixels) => adjust(pixels, values[0] ?? 0, values[1] ?? 0, values[2] ?? 0));
        break;
      }
      case 'text': {
        if (operation.x < 0 || operation.y < 0 || operation.x >= image.width || operation.y >= image.height) throw outside('The text');
        const colour = parseColour(operation.color ?? '#000000');
        if (!colour) throw new OperationError(index, 'The colour must be written as #rgb or #rrggbb, such as #ff0000.');
        image = await text(image, operation.text, operation.x, operation.y, operation.size ?? 16, colour);
        break;
      }
    }
  }
  return image;
}
