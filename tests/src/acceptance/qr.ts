// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import qrcode from 'qrcode-generator';
import sharp from 'sharp';

export async function matchesDefaultQrPng(png: Buffer, address: string): Promise<boolean> {
  const reference = qrcode(0, 'M');
  reference.addData(address, 'Byte');
  reference.make();
  const modules = reference.getModuleCount();
  const { data, info } = await sharp(png).trim({ background: '#fff', threshold: 32 }).flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 || info.width !== info.height || info.width < modules) return false;
  const centre = (module: number) => Math.floor((module + 0.5) * info.width / modules);
  for (let row = 0; row < modules; row++) {
    for (let col = 0; col < modules; col++) {
      const pixel = data[centre(row) * info.width + centre(col)];
      if (pixel === undefined || (pixel < 128) !== reference.isDark(row, col)) return false;
    }
  }
  return true;
}
