// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { LinkHost } from '@mados/shared';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import type { Deps } from './deps.ts';
import { linkService, type LinkService } from './serve.ts';
import { cardUndoTargets } from './cards.ts';
import { LINK_KIND, undoTargets } from './store.ts';
import { linkTimeline } from './timeline.ts';
import { cardTools } from './tools/cards.ts';
import { passTools } from './tools/passes.ts';
import { linkTools } from './tools/links.ts';
import { statsTools } from './tools/stats.ts';
import type { VisitorPlace } from './visits.ts';
import type { WalletIssuer } from './wallets.ts';

export type { LinkService } from './serve.ts';
export type { VisitorPlace } from './visits.ts';
export { CARD_PATH, CLICK_PATH, GONE_PATH, SCAN_PATH } from './store.ts';
export type { WalletIssuer, WalletPassContent, WalletPlatform } from './wallets.ts';

export interface LinksOptions {
  pools: { migrator: Pool };
  runtime: () => Runtime;
  linkHost?: LinkHost | null;
  fallbackOrigin?: string;
  hostOf?: (request: Request) => string;
  visitor?: (request: Request) => VisitorPlace;
  key?: Buffer | null;
  wallets?: WalletIssuer | null;
  now?: () => number;
}

export interface LinksModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  service: LinkService;
}

export function createLinks(options: LinksOptions): LinksModule {
  const now = options.now ?? Date.now;
  registerKindHooks(LINK_KIND, { timeline: linkTimeline });
  const deps: Deps = { now, linkHost: options.linkHost ?? null, fallbackOrigin: options.fallbackOrigin ?? 'https://localhost', key: options.key ?? null };
  return {
    tools: [...linkTools(deps), ...statsTools(), ...cardTools(deps), ...passTools(options.wallets ?? null)],
    undoTargets: { ...undoTargets(now), ...cardUndoTargets(now) },
    service: linkService({
      migrator: options.pools.migrator,
      runtime: options.runtime,
      linkHost: deps.linkHost,
      fallbackOrigin: deps.fallbackOrigin,
      key: deps.key,
      ...(options.hostOf ? { hostOf: options.hostOf } : {}),
      ...(options.visitor ? { visitor: options.visitor } : {}),
    }),
  };
}
