// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ProviderConnection, TenantDatabase } from '@mados/db';
import type { FilePut } from '@mados/record-core';
import type { ChannelProviders, NumberWebhooks, Scan } from './providers.ts';
import type { SearchIndexOptions } from '@mados/search';
import type { TextRamp } from './volume.ts';

export interface Deps {
  db: TenantDatabase;
  providers: ChannelProviders;
  guidePrice: (item: string, units: number) => number;
  files: FilePut;
  scan: Scan;
  numbers: NumberWebhooks | null;
  findConnection: (provider: string, ref: string) => Promise<ProviderConnection | null>;
  defaultSender: (place: { subAccountId: string; accountId: string }) => Promise<string | null>;
  now: () => number;
  search: SearchIndexOptions | null;
  textRamp: TextRamp;
}
