// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { PNG_SIGNATURE } from '../src/images.ts';

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

export function pngWith(width: number, height: number, idat?: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  let data = idat;
  if (!data) {
    const rows: Buffer[] = [];
    for (let y = 0; y < height; y++) {
      const row = Buffer.alloc(1 + width * 3);
      for (let x = 0; x < width; x++) row.set(x === 0 ? [255, 0, 0] : [0, (x * 7 + y * 3) & 255, 255], 1 + x * 3);
      rows.push(row);
    }
    data = deflateSync(Buffer.concat(rows));
  }
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
}

export function readPng(bytes: Buffer): { width: number; height: number; pixel(x: number, y: number): [number, number, number] } {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let palette: Buffer | null = null;
  const idat: Buffer[] = [];
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('ascii', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error(`a PNG of bit depth ${body[8]} or interlaced`);
      channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[body[9] ?? 0] ?? 0;
    }
    if (type === 'PLTE') palette = body;
    if (type === 'IDAT') idat.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i] ?? 0;
      const a = i >= channels ? (out[y * stride + i - channels] ?? 0) : 0;
      const b = y > 0 ? (out[(y - 1) * stride + i] ?? 0) : 0;
      const c = y > 0 && i >= channels ? (out[(y - 1) * stride + i - channels] ?? 0) : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter] ?? 0;
      out[y * stride + i] = (x + predicted) & 255;
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const i = y * stride + x * channels;
      if (palette) {
        const p = (out[i] ?? 0) * 3;
        return [palette[p] ?? 0, palette[p + 1] ?? 0, palette[p + 2] ?? 0];
      }
      if (channels <= 2) return [out[i] ?? 0, out[i] ?? 0, out[i] ?? 0];
      return [out[i] ?? 0, out[i + 1] ?? 0, out[i + 2] ?? 0];
    },
  };
}

export function gifFrames(bytes: Buffer): number {
  let at = 13 + ((bytes[10] ?? 0) & 0x80 ? 3 * 2 ** (((bytes[10] ?? 0) & 7) + 1) : 0);
  let frames = 0;
  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      at += 2;
      while ((bytes[at] ?? 0) !== 0) at += (bytes[at] ?? 0) + 1;
      at += 1;
      continue;
    }
    if (kind !== 0x2c) break;
    frames++;
    const flags = bytes[at + 9] ?? 0;
    at += 10 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0) + 1;
    while ((bytes[at] ?? 0) !== 0) at += (bytes[at] ?? 0) + 1;
    at += 1;
  }
  return frames;
}

export const CMYK_JPEG = Buffer.from(
  '/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/8AAFAgAAgAEBEMRAE0RAFkRAEsRAP/EABUAAQEAAAAAAAAAAAAAAAAAAAcI/8QAIBAAAQIFBQAAAAAAAAAAAAAAAAIEBgc3dbMBBTVzsv/aAA4EQwBNAFkASwAAPwATmnU6L7w8zLBrauLZ9KPOg/ynpZBtlZYEFUn/2Q==',
  'base64',
);
export const PNG_16_BIT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACEAIAAACgWjZ3AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4/58BCiAsOIlLAgB+wQ/x5JYiLAAAAABJRU5ErkJggg==',
  'base64',
);
export const P3_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAABP2lDQ1BpY2MAABiVfZC/SwJxGMY/l5V1WBA5Fhyh0FAQOdRSgRcFQRFqoDadp2agctz3wuZqqiVqibamGiJoaGjSsTEIHCv8AxoKaujHxVcHLahneT88PC/vywPKY94siHYNCkXHjsyHtXgiqXlrePDTTS+DhimsxehcDEAYJWE6dp4feq2iyHk3mjOK6a3amb23O/MWnL4+eApUL/hfajojTOADCJiW7YCiAUMlx5I8C/jNnJEGJQ6M2PFEEpQd6a81+EhyqsHnku1YRAelAmhrLZxq4UJ+Q96Vkt/7MsWVKNAFDCBYJoT+R6azntHRGQPZ1+8eRDY03tjyhaHj3nVfguA9hM99130/cd2vJfAcQ8Xf3N9+gKmypKa3UIbLCVCvmt7wJPSpcLNpGbZRtzxAW3Ydnk+hJwH9t6CufgN5X15BavQKkAAAAAlwSFlzAAAD6AAAA+gBtXtSawAAABJJREFUCJljeGWsxMDwFYqQOQBpkgg9bEFWhwAAAABJRU5ErkJggg==',
  'base64',
);
export const EXIF_6_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAABP2lDQ1BpY2MAABiVfZC/SwJxGMY/11WWWA05NBQcJU0FUUtTgYZOEfgj1Kbz/FGgdt33QprLoaloiEZrCaLZxhz6A4KgIQqirdWghpKLrw5aUM/yfnh4Xt6XB5TnvFEQ3RoUirYVDvm1eCKpuV5Q8dLPIGO6IczlSDAKIPSSMGwrzw+936PIeTe9rhfTO6/Xq8kFpbo7UY4FP1Yu+F/udEYYwBfgM0zLBkUDxku2KXkJ8BrrehqUODBlxRNJUPakn2vxieRUiy8lW9FwAJQaoOU6ONXBhfy2vCslv/dkirEI0AeMIggTwv9HpreZCRBgBmRfv3sQ2bnZ1pZnEXqeHOdtElyH0DhynM9Tx2mcgfoIta32/mYF5uugHrS91DFc7cPIQ9vzVWCoDNUbU7f0pqUCXdkNqJ/DQAKGb8G99g3j4l+x2lMbhgAAALRlWElmSUkqAAgAAAAGABIBAwABAAAABgAAABoBBQABAAAAVgAAABsBBQABAAAAXgAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAZgAAAAAAAAA4YwAA6AMAADhjAADoAwAABgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAAAQAAAADoAQAAQAAAAIAAAAAAAAAbZ57xwAAAAlwSFlzAAAD6AAAA+gBtXtSawAAABJJREFUCJlj+M/AwMDwH4qQOQBjtgf59+8t5wAAAABJRU5ErkJggg==',
  'base64',
);
export const EXIF_6_JPEG = Buffer.from(
  '/9j/4QC8RXhpZgAASUkqAAgAAAAGABIBAwABAAAABgAAABoBBQABAAAAVgAAABsBBQABAAAAXgAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAZgAAAAAAAAA4YwAA6AMAADhjAADoAwAABgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAAAQAAAADoAQAAQAAAAIAAAAAAAAA/+IB8ElDQ19QUk9GSUxFAAEBAAAB4GxjbXMEIAAAbW50clJHQiBYWVogB+IAAwAUAAkADgAdYWNzcE1TRlQAAAAAc2F3c2N0cmwAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y1oYW5keem/Vlo+AbaDI4VVRvdPqgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKZGVzYwAAAPwAAAAkY3BydAAAASAAAAAid3RwdAAAAUQAAAAUY2hhZAAAAVgAAAAsclhZWgAAAYQAAAAUZ1hZWgAAAZgAAAAUYlhZWgAAAawAAAAUclRSQwAAAcAAAAAgZ1RSQwAAAcAAAAAgYlRSQwAAAcAAAAAgbWx1YwAAAAAAAAABAAAADGVuVVMAAAAIAAAAHABzAFIARwBCbWx1YwAAAAAAAAABAAAADGVuVVMAAAAGAAAAHABDAEMAMAAAWFlaIAAAAAAAAPbWAAEAAAAA0y1zZjMyAAAAAAABDD8AAAXd///zJgAAB5AAAP2S///7of///aIAAAPcAADAcVhZWiAAAAAAAABvoAAAOPIAAAOPWFlaIAAAAAAAAGKWAAC3iQAAGNpYWVogAAAAAAAAJKAAAA+FAAC2xHBhcmEAAAAAAAMAAAACZmkAAPKnAAANWQAAE9AAAApb/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8AAEQgAAgAEAwEiAAIRAQMRAf/EABUAAQEAAAAAAAAAAAAAAAAAAAAH/8QAGxABAAAHAAAAAAAAAAAAAAAAAAECBAU0c7H/xAAVAQEBAAAAAAAAAAAAAAAAAAAECP/EABwRAAAGAwAAAAAAAAAAAAAAAAABAzRysQIEBf/aAAwDAQACEQMRAD8Agdwz6nbN2IChec0SjjRAW+6VkdmP/9k=',
  'base64',
);
export const ANIMATED_GIF = Buffer.from(
  'R0lGODlhBAACAIEAAExpcf8AAAAA/wAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAABAACAAACA4xuVwAh+QQFCgAAACwAAAAABAACAIBMaXEAAAACA4xvBQA7',
  'base64',
);
export const ANIMATED_WEBP = Buffer.from(
  'UklGRsAAAABXRUJQVlA4WAoAAAACAAAAAwAAAQAAQU5JTQYAAAD/////AABBTk1GXAAAAAAAAAAAAAMAAAEAAGQAAAJWUDggRAAAALACAJ0BKgQAAgABQCYlqAJ0RwB+gGWAfoAC3ay8LAD+/Xc3zRFp/8Th7hiP//nEX//E4e4Yj/83D/uq+HikfdV7/uAAQU5NRjAAAAAAAAAAAAADAAABAABkAAAAVlA4IBgAAAA0AQCdASoEAAIAAAAmJaQAA3AA/v02aAA=',
  'base64',
);
export const PALETTE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAMAAABIdo1RAAAABlBMVEUAAP//AADF+ovTAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgZGBgYAARAAAXAAPUE/rdAAAAAElFTkSuQmCC',
  'base64',
);
export const PROGRESSIVE_JPEG = Buffer.from(
  '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wgARCAACAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAVAQEBAAAAAAAAAAAAAAAAAAADB//aAAwDAQACEAMQAAABgRQg/8QAFRABAQAAAAAAAAAAAAAAAAAAAzL/2gAIAQEAAQUCS//EABgRAAIDAAAAAAAAAAAAAAAAAAACAzNx/9oACAEDAQE/AZ7W0//EABkRAAEFAAAAAAAAAAAAAAAAAAABAgQzcf/aAAgBAgEBPwGPU3EP/8QAFhAAAwAAAAAAAAAAAAAAAAAAAAJx/9oACAEBAAY/Amp//8QAFRABAQAAAAAAAAAAAAAAAAAAAKH/2gAIAQEAAT8hqP/aAAwDAQACAAMAAAAQD//EABcRAAMBAAAAAAAAAAAAAAAAAAABobH/2gAIAQMBAT8Qtaz/xAAXEQADAQAAAAAAAAAAAAAAAAAAAVHw/9oACAECAQE/ENyI/8QAFxAAAwEAAAAAAAAAAAAAAAAAAAFR8P/aAAgBAQABPxDOrP/Z',
  'base64',
);
