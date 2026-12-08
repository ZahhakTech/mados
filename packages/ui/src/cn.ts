// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';
import { colourNames, radiusNames, shadowNames, spacingNames, typeStyleNames } from './tokens.generated.ts';

const merge = extendTailwindMerge({
  override: {
    theme: {
      color: [...colourNames],
      text: [...typeStyleNames],
      radius: [...radiusNames],
      shadow: [...shadowNames],
      font: ['sans', 'mono', 'code', 'signature'],
      'font-weight': ['regular', 'medium', 'semibold', 'bold'],
    },
  },
  extend: {
    theme: { spacing: [...spacingNames] },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return merge(clsx(inputs));
}
