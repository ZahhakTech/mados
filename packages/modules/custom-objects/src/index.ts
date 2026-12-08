// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKinds, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import { registerSearchSource } from '@mados/search';
import type { AnyTool } from '@mados/tools';
import { OBJECT_LINE, PREFIX, customObjectUndoTarget, resolveObjectKind } from './objects.ts';
import { RECORD_LINE, checkObjectsAfterUndo, objectRecordUndoTarget } from './records.ts';
import { OBJECT_RECORD_SEARCH } from './search.ts';
import { IMPORT_OWNER, importOwner, ioTools } from './tools/io.ts';
import { objectTools } from './tools/objects.ts';
import { recordTools } from './tools/records.ts';

export const customObjectUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [OBJECT_LINE]: { ...customObjectUndoTarget, afterUndo: checkObjectsAfterUndo },
  [RECORD_LINE]: objectRecordUndoTarget,
};

export const customObjectFileOwners: Readonly<Record<string, FileOwner>> = { [IMPORT_OWNER]: importOwner };

export interface CustomObjectsOptions {
  files: FilePut;
}

export interface CustomObjectsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
}

export function createCustomObjects(options: CustomObjectsOptions): CustomObjectsModule {
  registerKinds(PREFIX, resolveObjectKind);
  registerSearchSource(OBJECT_RECORD_SEARCH);
  const tools = [...objectTools(), ...recordTools(), ...ioTools({ files: options.files })];
  return { tools, undoTargets: customObjectUndoTargets, fileOwners: customObjectFileOwners };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
