// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { funnelCrmSource } from './funnels.ts';
import type { Fetch } from './http.ts';
import { hubspotSource } from './hubspot.ts';
import type { ImportSource, ImportSources } from './port.ts';

export function importSourcesOver(fetch: Fetch): ImportSources {
  const all = [funnelCrmSource({ fetch }), hubspotSource({ fetch })];
  return Object.fromEntries(all.map((source) => [source.name, source])) as Record<ImportSource['name'], ImportSource>;
}
