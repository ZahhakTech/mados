// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Instant } from './shared-stage3.ts';
import { Id, contract, z } from './shared.ts';

const RowKind = z.enum(['message', 'call', 'booking', 'payment', 'opt-out']);
export const SourceKind = z.enum(['company', 'contact', 'opportunity', 'appointment', 'note', 'task']);
const KindCount = z.object({ made: z.number().int(), updated: z.number().int(), skipped: z.number().int() });

export const Import = z.object({
  id: Id,
  status: z.enum(['running', 'finished', 'removed', 'stopped']),
  source: z.string().nullable(),
  fileName: z.string(),
  format: z.enum(['json', 'csv', 'api']),
  total: z.number().int(),
  written: z.number().int(),
  skipped: z.number().int(),
  byKind: z.object({ message: z.number().int(), call: z.number().int(), booking: z.number().int(), payment: z.number().int(), optOut: z.number().int() }),
  problems: z.array(z.object({ row: z.number().int(), kind: z.union([RowKind, SourceKind]), reason: z.string(), sourceId: z.string().nullable().optional(), name: z.string().nullable().optional() })),
  startedBy: Id.nullable(),
  startedAt: Instant,
  finishedAt: Instant.nullable(),
  removableUntil: Instant.nullable(),
  removedAt: Instant.nullable(),
  origin: z.enum(['file', 'api']).optional(),
  connectionId: Id.nullable().optional(),
  sourceName: z.string().nullable().optional(),
  business: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  phase: SourceKind.nullable().optional(),
  records: z.object({ company: KindCount, contact: KindCount, opportunity: KindCount, appointment: KindCount, note: KindCount, task: KindCount }).nullable().optional(),
  notes: z.array(z.string()).optional(),
  waiting: z.object({ reason: z.string(), until: Instant }).nullable().optional(),
});

export const ImportStart = contract({
  name: 'imports.start',
  input: z.object({ file: z.object({ name: z.string(), contentBase64: z.string() }), source: z.string().optional() }),
  output: Import,
  errors: { forbidden: 'no manage-settings in Settings', invalid_input: 'a file in a format we do not read (file), naming the format' },
});
export const ImportGet = contract({ name: 'imports.get', input: z.object({ id: Id }), output: Import, errors: { not_found: "another Sub-account's import" } });
export const ImportRemove = contract({
  name: 'imports.remove',
  input: z.object({ id: Id }),
  output: Import,
  errors: { invalid_input: 'an import still running, or finished more than 30 days ago (id)' },
});

export const Source = z.string();

export const Connection = z.object({
  id: Id,
  source: Source,
  title: z.string(),
  business: z.object({ id: z.string(), name: z.string() }),
  parentId: z.string().nullable(),
  lastFour: z.string(),
  status: z.enum(['connected', 'refused', 'disconnected']),
  problem: z.string().nullable(),
  connectedBy: Id.nullable(),
  connectedAt: Instant,
});

export const SourceConnect = contract({
  name: 'imports.sources.connect',
  input: z.object({ source: Source, token: z.string(), businessId: z.string().optional(), parentId: z.string().optional() }),
  output: z.object({ connection: Connection.nullable(), businesses: z.array(z.object({ id: z.string(), name: z.string() })) }),
  errors: { forbidden: 'no manage-settings in Settings', invalid_input: 'a key the source does not take (token), or a business it does not reach (businessId)' },
});
export const SourceList = contract({
  name: 'imports.sources.list',
  input: z.object({}),
  output: z.object({ connections: z.array(Connection), available: z.array(z.object({ source: Source, title: z.string(), businessId: z.boolean(), parentId: z.boolean(), hint: z.string() })) }),
  errors: {},
});
export const SourceDisconnect = contract({ name: 'imports.sources.disconnect', input: z.object({ id: Id }), output: Connection, errors: { not_found: "another Sub-account's connection" } });

const Action = z.enum(['match', 'create', 'skip']);
export const Proposal = z.object({
  connection: Connection,
  kinds: z.array(z.object({ kind: SourceKind, total: z.number().int().nullable() })),
  users: z.array(z.object({ sourceId: z.string(), name: z.string(), email: z.string().nullable(), userId: Id.nullable() })),
  fields: z.array(z.object({ sourceId: z.string(), object: z.enum(['contact', 'company', 'opportunity']), name: z.string(), type: z.string(), options: z.array(z.string()), action: Action, key: z.string().nullable() })),
  pipelines: z.array(z.object({ sourceId: z.string(), name: z.string(), stages: z.array(z.object({ sourceId: z.string(), name: z.string(), stageId: Id.nullable() })), action: Action, pipelineId: Id.nullable() })),
  calendars: z.array(z.object({ sourceId: z.string(), name: z.string(), action: Action, calendarId: Id.nullable() })),
  customValues: z.array(z.object({ sourceId: z.string(), name: z.string(), value: z.string(), action: Action, customValueId: Id.nullable() })),
});
export const SourcePreview = contract({
  name: 'imports.sources.preview',
  input: z.object({ connectionId: Id }),
  output: Proposal,
  errors: { forbidden: 'no manage-settings in Settings', not_found: "another Sub-account's connection", invalid_input: 'a disconnected connection, or a source that cannot be read (connectionId)' },
});

const Choice = z.object({ sourceId: z.string(), action: Action });
export const SourceStart = contract({
  name: 'imports.sources.start',
  input: z.object({
    connectionId: Id,
    kinds: z.array(SourceKind).optional(),
    users: z.array(z.object({ sourceId: z.string(), userId: Id.nullable() })).optional(),
    fields: z.array(Choice.extend({ key: z.string().optional() })).optional(),
    pipelines: z.array(Choice.extend({ pipelineId: Id.optional() })).optional(),
    calendars: z.array(Choice.extend({ calendarId: Id.optional() })).optional(),
    customValues: z.array(Choice).optional(),
  }),
  output: Import,
  errors: { forbidden: 'no manage-settings in Settings', not_found: "another Sub-account's connection", invalid_input: 'a disconnected connection or an unreadable source (connectionId); a User, field, pipeline or calendar chosen that is not here' },
});
