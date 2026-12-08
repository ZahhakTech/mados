// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { LinkHost } from '@mados/shared';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import type { Deps } from './deps.ts';
import { referralService, type ReferralService } from './serve.ts';
import { checkAffiliateMerge, followAffiliateMerge, mergeUndoTargets } from './merge.ts';
import { AFFILIATE_KIND, holdUndoPrograms, undoTargets } from './store.ts';
import { affiliateTools } from './tools/affiliates.ts';
import { clickTools } from './tools/clicks.ts';
import { commissionTools } from './tools/commissions.ts';
import { paymentTools } from './tools/payments.ts';
import { payoutTools } from './tools/payouts.ts';
import { portalTools } from './tools/portal.ts';
import { programTools } from './tools/programs.ts';
import { referralTools } from './tools/referrals.ts';
import { trashTools } from './tools/trash.ts';

export { AFFILIATE_METRICS } from './metrics.ts';
export type { ReferralService } from './serve.ts';
export { JOIN_PATH, REF_PATH } from './store.ts';

export interface AffiliatesOptions {
  pools: { migrator: Pool };
  runtime: () => Runtime;
  linkHost?: LinkHost | null;
  fallbackOrigin?: string;
  hostOf?: (request: Request) => string;
  addressOf?: (request: Request) => string | null;
  now?: () => number;
}

export interface AffiliatesModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  service: ReferralService;
}

export function createAffiliates(options: AffiliatesOptions): AffiliatesModule {
  const now = options.now ?? Date.now;
  const deps: Deps = { now, linkHost: options.linkHost ?? null, fallbackOrigin: options.fallbackOrigin ?? 'https://localhost' };
  registerKindHooks(AFFILIATE_KIND, { merged: followAffiliateMerge, mergeCheck: checkAffiliateMerge, beforeUndoLock: holdUndoPrograms });
  return {
    tools: [...programTools(), ...affiliateTools(deps), ...clickTools(), ...referralTools(), ...commissionTools(), ...paymentTools(), ...payoutTools(), ...portalTools(deps), ...trashTools()],
    undoTargets: { ...undoTargets(now), ...mergeUndoTargets() },
    service: referralService({
      migrator: options.pools.migrator,
      runtime: options.runtime,
      linkHost: deps.linkHost,
      fallbackOrigin: deps.fallbackOrigin,
      ...(options.hostOf ? { hostOf: options.hostOf } : {}),
      ...(options.addressOf ? { addressOf: options.addressOf } : {}),
    }),
  };
}
