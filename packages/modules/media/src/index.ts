// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RecordUndoTarget } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { undoTargets, type MediaFiles, type MediaLinks } from './store.ts';
import { imageTools } from './tools/images.ts';
import { libraryTools } from './tools/library.ts';
import { usageTools } from './tools/usage.ts';

export interface MediaOptions {
  files: MediaFiles;
  links: MediaLinks;
  now?: () => number;
}

export interface MediaModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
}

export function createMedia(options: MediaOptions): MediaModule {
  const deps = { files: options.files, links: options.links, now: options.now ?? Date.now };
  return { tools: [...libraryTools(deps), ...imageTools(deps), ...usageTools()], undoTargets: undoTargets(deps) };
}

export { imageSize } from './codecs.ts';
export { SIZE_LIMITS } from './detect.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
