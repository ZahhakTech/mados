// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Filter, Id, contactDisplayName, invalid, jsonParam, RecordKind, recordTool } from '@mados/record-core';
import { ToolError, type AnyTool, type CallResult, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import type { Records } from '../types.ts';

const AnyRecord = z.object({ kind: RecordKind, id: Id, name: z.string(), fields: z.record(z.string(), z.unknown()) });
type AnyRecordOut = z.infer<typeof AnyRecord>;

const GROUPS: Readonly<Record<string, string>> = {
  contact: 'contacts',
  company: 'companies',
  opportunity: 'opportunities',
  task: 'tasks',
  project: 'projects',
  ticket: 'tickets',
};

const isCustom = (kind: string) => kind.startsWith('custom:');

function toolOf(kind: string, action: 'list' | 'create' | 'update' | 'delete'): string {
  if (isCustom(kind)) return `custom-objects.records.${action}`;
  const group = GROUPS[kind];
  if (!group) throw invalid('kind', `Records of kind ${kind} are not changed through these tools.`);
  return `${group}.${action}`;
}

function dataOf(result: CallResult, tool: string): Record<string, unknown> {
  if (result.ok) return (result.data ?? {}) as Record<string, unknown>;
  if (result.error.code === 'unknown_tool') throw invalid('kind', `${tool} is not available here yet.`);
  throw new ToolError(result.error);
}

function shaped(records: Records, tool: string, kind: string, values: Record<string, unknown>): Record<string, unknown> {
  if (isCustom(kind)) return { fields: values };
  const def: AnyTool | undefined = records.tools[tool];
  const shape = def ? def.input.shape : {};
  const top: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key in shape && key !== 'id' && key !== 'fields' && key !== 'version' && key !== 'objectId') top[key] = value;
    else custom[key] = value;
  }
  return Object.keys(custom).length ? { ...top, fields: custom } : top;
}

function asRecord(kind: string, data: Record<string, unknown>): AnyRecordOut {
  const { id, fields, ...rest } = data;
  delete rest['version'];
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const person = contactDisplayName({ firstName: text(rest['firstName']), lastName: text(rest['lastName']), ...(kind === 'contact' ? { email: text(rest['email']), phone: text(rest['phone']) } : {}) });
  const name = text(rest['name']) || person || text(rest['title']) || text(rest['subject']);
  const own = fields !== null && typeof fields === 'object' ? (fields as Record<string, unknown>) : {};
  return { kind, id: String(id), name, fields: { ...rest, ...own } };
}

const objectOf = (kind: string): Record<string, unknown> => (isCustom(kind) ? { objectId: kind.slice('custom:'.length) } : {});

async function call(context: ToolContext, tool: string, input: Record<string, unknown>, key: string): Promise<Record<string, unknown>> {
  return dataOf(await context.tools.call(tool, input, { key }), tool);
}

export function anyRecordTools(records: Records): AnyTool[] {
  const search = recordTool({
    name: 'records.search',
    title: 'Find Records by their fields',
    description:
      'Use this to find Contacts, Companies or other Records whose fields exactly equal the values given, such as an email or phone. Returns the matches, oldest first, and how many matched.',
    input: z.object({
      kind: RecordKind,
      equals: jsonParam(z.record(z.string(), z.unknown())).describe(
        'The values every match has, such as {"email": "ada@example.com"}: standard fields by name, custom fields by key; emails ignore case.',
      ),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }),
    output: z.object({ records: z.array(AnyRecord), count: z.number().int() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ kind: 'company', equals: { name: 'Northwind' } }, { kind: 'contact', equals: { email: 'ada@example.com' } }],
    mcp: { core: true },
    handler: async (input, context) => {
      const conditions = Object.entries(input.equals).map(([field, value]) => ({ field, op: 'is', value }));
      if (conditions.length === 0) throw invalid('equals', 'Give at least one field to search by.');
      const filter = conditions.length === 1 ? conditions[0] : { all: conditions };
      if (!Filter.safeParse(filter).success) throw invalid('equals', 'Each value must be text, a number, true or false.');
      const tool = toolOf(input.kind, 'list');
      const limit = input.limit ?? 20;
      const page = await call(context, tool, { ...objectOf(input.kind), filter, sort: [{ field: 'createdAt', direction: 'asc' }], limit }, 'list');
      const found = Object.values(page).find(Array.isArray) as Record<string, unknown>[] | undefined;
      const count = typeof page['count'] === 'number' ? page['count'] : (found?.length ?? 0);
      return { records: (found ?? []).map((data) => asRecord(input.kind, data)), count };
    },
  });

  const create = recordTool({
    name: 'records.create',
    calls: 'any',
    title: 'Add a Record of any kind',
    description: "Adds a Record of one kind through that kind's own add tool, with its rights, checks and duplicate rules: standard fields by name, custom fields by key.",
    input: z.object({ kind: RecordKind, fields: z.record(z.string(), z.unknown()) }),
    output: AnyRecord,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'create' },
    examples: [{ kind: 'company', fields: { name: 'Contoso' } }],
    handler: async (input, context) => {
      const tool = toolOf(input.kind, 'create');
      const made = await call(context, tool, { ...objectOf(input.kind), ...shaped(records, tool, input.kind, input.fields) }, 'create');
      return asRecord(input.kind, made);
    },
  });

  const update = recordTool({
    name: 'records.update',
    calls: 'any',
    title: 'Change a Record of any kind',
    description: "Changes fields of a Record of one kind through that kind's own edit tool, with its rights and checks: only the fields given change, null clears one.",
    input: z.object({ kind: RecordKind, id: Id, fields: z.record(z.string(), z.unknown()) }),
    output: AnyRecord,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ kind: 'company', id: EXAMPLE_ID, fields: { city: 'Lyon' } }],
    handler: async (input, context) => {
      const tool = toolOf(input.kind, 'update');
      const saved = await call(context, tool, { id: input.id, ...shaped(records, tool, input.kind, input.fields) }, 'update');
      return asRecord(input.kind, saved);
    },
  });

  const remove = recordTool({
    name: 'records.delete',
    calls: 'any',
    title: 'Delete a Record of any kind',
    description: "Moves a Record of one kind to the trash through that kind's own delete tool, with its rights and its approval for an agent deleting many Records.",
    input: z.object({ kind: RecordKind, id: Id }),
    output: AnyRecord,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'delete' },
    examples: [{ kind: 'company', id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const tool = toolOf(input.kind, 'delete');
      const gone = await call(context, tool, { id: input.id }, 'delete');
      return asRecord(input.kind, gone);
    },
  });

  return [search, create, update, remove];
}
