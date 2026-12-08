// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import { createCatalog } from './catalog.ts';
import { undoTargets } from './store.ts';
import { appTools } from './tools/apps.ts';
import { listingTools } from './tools/listings.ts';
import { resaleEndedTool, resaleSetTool } from './tools/resale.ts';

export interface MarketplaceOptions {
  pools: { migrator: Pool };
}

export interface MarketplaceModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export function createMarketplace(options: MarketplaceOptions): MarketplaceModule {
  const catalog = createCatalog(options.pools.migrator);
  return {
    tools: [...listingTools({ catalog }), ...appTools({ catalog }), resaleSetTool({ catalog }), resaleEndedTool()],
    undoTargets: undoTargets(),
  };
}
