// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { generateClientSource } from '../generators/client.ts';
import { createSampleRegistry } from './notes.ts';

export const LICENCE_HEADER = [
  'Copyright (c) 2026 Hachly Limited and contributors',
  'SPDX-License-Identifier: AGPL-3.0-only',
  'Additional terms: see LICENSE-EXCEPTION.md and NOTICE',
] as const;

export function sampleClientSource(): string {
  return generateClientSource(createSampleRegistry().registry, { header: LICENCE_HEADER });
}
