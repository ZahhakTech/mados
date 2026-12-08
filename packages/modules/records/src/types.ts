// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool, PermissionCheck, Runtime } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { FieldDef, FileOwner, Place, RecordUndoTarget } from '@mados/record-core';

export interface FileStore {
  put(db: ClientBase, place: Place, key: string, content: Buffer): Promise<void>;
  get(place: Place, key: string): Promise<Buffer | null>;
  size(place: Place, key: string): Promise<number | null>;
  slice(place: Place, key: string, from: number, to: number): Promise<Buffer | null>;
}

export interface FileLinks {
  issue(place: Place, fileId: string): { url: string; expiresAt: string };
  publicUrl(place: Place, fileId: string): string;
  previousPublicUrl?(place: Place, fileId: string): string;
}

export interface Records {
  defs(db: ClientBase, place: Place, kind: string): Promise<FieldDef[]>;
  files: FileStore;
  links: FileLinks;
  wake(): void;
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
  tools: Readonly<Record<string, AnyTool>>;
  permissions?: PermissionCheck;
  now: () => number;
  runtime?: () => Runtime;
}
