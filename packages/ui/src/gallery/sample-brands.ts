// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

/* eslint-disable design/no-raw-styles */

import type { BrandColours } from '../theme/brand.ts';

export const sampleBrands: Record<string, BrandColours> = {
  default: {},
  forest: { light: { accent: '#1b6b3a', accentText: '#ffffff' }, dark: { accent: '#2f8f55', accentText: '#ffffff' } },
  plum: { light: { accent: '#7a2e8c', accentText: '#ffffff' }, dark: { accent: '#9b4dae', accentText: '#ffffff' } },
  'too pale': { light: { accent: '#ffd400', accentText: '#ffffff' } },
};
