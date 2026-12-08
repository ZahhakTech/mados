// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget } from '@mados/record-core';
import type { LinkHost } from '@mados/shared';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import type { ProspectData } from './provider.ts';
import { auditService, type AuditService } from './serve.ts';
import { KIND, prospectUndoTarget } from './store.ts';
import { auditTools } from './tools/audits.ts';
import { DRAFT_KIND, prospectTools } from './tools/prospects.ts';
import { crmTools } from './tools/crm.ts';
import { draftUndoTarget } from './drafts.ts';

export type { AreaReport, AuditAnswer, AuditArea, ProspectData, ProspectHit, SearchAnswer } from './provider.ts';
export { AUDIT_AREAS } from './provider.ts';
export type { AuditService } from './serve.ts';

export interface ProspectingOptions {
  pools: { migrator: Pool };
  runtime: () => Runtime;
  provider?: ProspectData | null;
  linkHost?: LinkHost | null;
  fallbackOrigin?: string;
  brandName?: (accountId: string, subAccountId: string) => Promise<string | null>;
  hostOf?: (request: Request) => string;
}

export interface ProspectingModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  service: AuditService;
}

export function createProspecting(options: ProspectingOptions): ProspectingModule {
  const provider = options.provider ?? null;
  return {
    tools: [
      ...prospectTools(provider),
      ...crmTools(),
      ...auditTools(provider, { linkHost: options.linkHost ?? null, fallbackOrigin: options.fallbackOrigin ?? 'https://localhost', brandName: options.brandName ?? (() => Promise.resolve(null)) }),
    ],
    undoTargets: { [KIND]: prospectUndoTarget, [DRAFT_KIND]: draftUndoTarget },
    service: auditService({ migrator: options.pools.migrator, runtime: options.runtime, ...(options.hostOf ? { hostOf: options.hostOf } : {}) }),
  };
}
export { prospectSeam, relayProspectData } from './relay.ts';
