// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { opportunityBulk } from './bulk.ts';
import { afterOpportunityUndo, followOpportunityMerge, holdUndoPipelines } from './opportunity.ts';
import { OPPORTUNITY_TIMELINE, opportunityTimeline } from './timeline.ts';
import { CARDS_KIND, KIND, PIPELINE_KIND, SETTINGS_KIND, cardsUndoTarget, opportunityHooks, opportunityUndoTarget, pipelinesSeen, pipelineUndoTarget, settingsUndoTarget } from './store.ts';
import { contactTools } from './tools/contacts.ts';
import { coreTools } from './tools/core.ts';
import { EXPORT_OWNER, exportFileOwner, exportTools } from './tools/export.ts';
import { IMPORT_OWNER, importOwner, importTools } from './tools/import.ts';
import { listTools } from './tools/list.ts';
import { pipelineTools } from './tools/pipelines.ts';
import { smartTagTools } from './tools/smart-tags.ts';
import { SMART_TAG_KIND, definedSmartTags, smartTagUndoTarget } from './smart-tags.ts';

export const opportunityUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [KIND]: { ...opportunityUndoTarget, afterUndo: afterOpportunityUndo },
  [PIPELINE_KIND]: pipelineUndoTarget,
  [SETTINGS_KIND]: settingsUndoTarget,
  [CARDS_KIND]: cardsUndoTarget,
  [SMART_TAG_KIND]: smartTagUndoTarget,
};

export const opportunityFileOwners: Readonly<Record<string, FileOwner>> = { [IMPORT_OWNER]: importOwner, [EXPORT_OWNER]: exportFileOwner };

export interface OpportunitiesOptions {
  files: FilePut;
  backgroundImports?: boolean;
}

export interface OpportunitiesModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

export function createOpportunities(options: OpportunitiesOptions): OpportunitiesModule {
  registerKindHooks(KIND, { ...opportunityHooks, bulk: opportunityBulk, merged: followOpportunityMerge, beforeUndoLock: holdUndoPipelines, defined: definedSmartTags });
  registerKindHooks(PIPELINE_KIND, { seesObjects: pipelinesSeen });
  registerKindHooks(CARDS_KIND, { private: true });
  registerKindHooks(OPPORTUNITY_TIMELINE, { timeline: opportunityTimeline });
  const tools = [...pipelineTools(), ...coreTools(), ...contactTools(), ...listTools(), ...smartTagTools(), ...importTools({ files: options.files, background: options.backgroundImports === true }), ...exportTools({ files: options.files })];
  return { tools, undoTargets: opportunityUndoTargets, fileOwners: opportunityFileOwners };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);

export { opportunityImportJobs } from './import-jobs.ts';
