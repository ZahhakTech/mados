// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { APPROVAL_KIND } from '@mados/approvals';
import type { TenantDatabase } from '@mados/db';
import { loadFields, registerKindHooks, type FileOwner, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, PermissionCheck, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { fileLinks, fileServer, postgresFileStore, randomSecret } from './files.ts';
import { activityTools } from './tools/activity.ts';
import { anyRecordTools } from './tools/any.ts';
import { bulkTools, createBulkRunner, type BulkRunner } from './tools/bulk.ts';
import { kindScopedTools, type KindScope } from './tools/kind-scoped.ts';

const KIND_SCOPES: readonly KindScope[] = [{ kind: 'opportunity', module: 'opportunities', prefix: 'opportunities', words: { one: 'an Opportunity', many: 'Opportunities' } }];
import { askedTools } from './tools/asked.ts';
import { fieldTools } from './tools/fields.ts';
import { mergeFieldTools } from './tools/merge-fields.ts';
import { fileTools } from './tools/files.ts';
import { linkTools } from './tools/links.ts';
import { noteTools } from './tools/notes.ts';
import { peopleTools } from './tools/people.ts';
import { smartListTools } from './tools/smart-lists.ts';
import { tagTools } from './tools/tags.ts';
import { trashTools } from './tools/trash.ts';
import { retentionTools } from './tools/retention.ts';
import type { FileLinks, FileStore, Records } from './types.ts';

export interface RecordsOptions {
  pools: { app: Pool; migrator: Pool };
  db: TenantDatabase;
  fileOrigin?: string;
  fileSecret?: Buffer;
  now?: () => number;
  fileStore?: FileStore;
  undoTargets?: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners?: Readonly<Record<string, FileOwner>>;
  tools?: Readonly<Record<string, AnyTool>>;
  bulkPollMs?: number;
  runtime?: () => Runtime;
  permissions?: PermissionCheck;
  onError?: (error: unknown) => void;
}

export interface RecordsModule {
  tools: AnyTool[];
  files: { fetch(request: Request): Promise<Response> };
  links: FileLinks;
  bulk: BulkRunner;
}

export const DEFAULT_FILE_ORIGIN = 'https://files.mados.localhost';

export function createRecords(options: RecordsOptions): RecordsModule {
  registerKindHooks(APPROVAL_KIND, { private: true });
  const store = options.fileStore ?? postgresFileStore(options.pools.migrator);
  const links = fileLinks({
    origin: options.fileOrigin ?? DEFAULT_FILE_ORIGIN,
    secret: options.fileSecret ?? randomSecret(),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  let records: Records | null = null;
  const now = options.now ?? Date.now;
  const bulk = createBulkRunner({
    db: options.db,
    scanner: options.pools.migrator,
    records: () => {
      if (!records) throw new Error('records are not ready');
      return records;
    },
    now,
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.bulkPollMs === undefined ? {} : { pollMs: options.bulkPollMs }),
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  records = {
    now,
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    defs: (db, place, kind) => loadFields(db, place, kind),
    files: store,
    links,
    wake: () => bulk.wake(),
    undoTargets: options.undoTargets ?? {},
    fileOwners: options.fileOwners ?? {},
    tools: options.tools ?? {},
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
  };
  const tools = [
    ...KIND_SCOPES.flatMap(kindScopedTools),
    ...peopleTools(records),
    ...tagTools(records),
    ...smartListTools(),
    ...fieldTools(),
    ...mergeFieldTools(),
    ...fileTools(records),
    ...noteTools(records),
    ...linkTools(),
    ...bulkTools(records),
    ...askedTools(),
    ...activityTools(records),
    ...anyRecordTools(records),
    ...trashTools(),
    ...retentionTools(),
  ];
  return { tools, files: fileServer({ links, store, reader: options.pools.migrator }), links, bulk };
}

export function createRecordsTools(deps: { pools: { app: Pool; migrator: Pool }; db: TenantDatabase }): AnyTool[] {
  return createRecords(deps).tools;
}

export { FILE_LINK_MAX_SECONDS, FILE_PATH, FILE_SIZE_LIMIT_BYTES, fileLinks, fileServer, isActiveType, postgresFileStore } from './files.ts';
export type { FileLinks, FileStore } from './types.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
